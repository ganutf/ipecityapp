import express, { type Express, type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import { registerRoutes } from "./routes";
import { initializeDatabase } from "./db";
import logger from "./logger";
import { AppError, getErrorMessage, getErrorStatus } from "./lib/errors";
import { restoreConsumedBody, type RawBodyRequest } from "./lib/rawBody";
import { validateEnvironment } from "./lib/validateEnv";

let readyPromise: Promise<void> | null = null;

/**
 * Validate the environment and open the database pool, once per process.
 * Concurrent callers share the same attempt. A failed attempt is forgotten so
 * the next caller retries instead of being stuck with a cached rejection.
 */
export function ensureServerReady(): Promise<void> {
  if (!readyPromise) {
    readyPromise = (async () => {
      validateEnvironment();
      await initializeDatabase();
    })().catch((error) => {
      readyPromise = null;
      throw error;
    });
  }
  return readyPromise;
}

function getAllowedOrigins(): string[] {
  const onVercel = Boolean(process.env.VERCEL);
  if (process.env.NODE_ENV !== "production" && !onVercel) {
    return ["http://localhost:5000", "http://127.0.0.1:5000", "http://localhost:5001", "http://127.0.0.1:5001"];
  }

  const origins = [
    process.env.FRONTEND_URL || "https://app.ipe.city",
    "https://app.ipe.city",
    "https://www.ipe.city",
    "https://ipe.city",
    "https://ipecity.replit.app",
  ];

  if (onVercel) {
    // Browsers send Origin on same-origin POSTs too, so a deployment has to allow its own *.vercel.app hosts.
    const hosts = [process.env.VERCEL_URL, process.env.VERCEL_BRANCH_URL, process.env.VERCEL_PROJECT_PRODUCTION_URL];
    origins.push(...hosts.filter(Boolean).map((host) => `https://${host}`));
  }

  return origins;
}

export interface CreateAppOptions {
  /** Mounts handlers ahead of all shared middleware (static assets, cold-start gate). */
  beforeMiddleware?: (app: Express) => void;
}

/**
 * Build the Express app shared by the long-running server (server/index.ts)
 * and the Vercel function (server/vercel.ts). Does not listen, start jobs or
 * touch the database.
 */
export function createApp({ beforeMiddleware }: CreateAppOptions = {}): Express {
  const app = express();

  beforeMiddleware?.(app);

  const allowedOrigins = getAllowedOrigins();
  app.use(cors({
    origin: (origin, callback) => {
      // No origin = page navigations, server-to-server, same-origin requests — always allow
      if (!origin) {
        return callback(null, true);
      }

      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      } else {
        logger.warn('CORS blocked origin', { origin, allowedOrigins });
        return callback(new Error('Not allowed by CORS'));
      }
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
  }));

  // Note: Security headers including CSP are set in server/middleware/validation.ts
  // via the securityHeaders() middleware function

  app.use(restoreConsumedBody);
  app.use(express.json({
    limit: '10mb',
    verify: (req, _res, buf) => {
      (req as RawBodyRequest).rawBody = buf;
    },
  })); // Limit request size & retain rawBody for Stripe webhook signature verification
  app.use(express.urlencoded({ extended: false, limit: '10mb' }));

  // Request logging middleware (simplified - static assets served first)
  app.use((req, res, next) => {
    const start = Date.now();
    const path = req.path;

    res.on("finish", () => {
      const duration = Date.now() - start;
      if (path.startsWith("/api")) {
        logger.info('API Request', {
          method: req.method,
          path,
          statusCode: res.statusCode,
          duration: `${duration}ms`
        });
      }
    });

    next();
  });

  registerRoutes(app);

  // Enhanced error handling middleware
  app.use((err: Error | AppError, req: Request, res: Response, _next: NextFunction) => {
    const status = getErrorStatus(err);
    const message = getErrorMessage(err);

    // Log error details for debugging
    logger.error(`Error ${status}: ${message} on ${req.method} ${req.path}`);
    if (status >= 500) {
      logger.error(`Stack trace: ${err.stack}`);
    }

    res.status(status).json({
      error: message,
      status,
      timestamp: new Date().toISOString()
    });
  });

  return app;
}
