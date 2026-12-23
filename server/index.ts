// Long-running server (npm run dev / npm run start). Vercel uses server/vercel.ts instead.
import express, { type Express } from "express";
import { createServer } from "http";
import { createApp, ensureServerReady } from "./app";
import { setupVite, serveStatic } from "./vite";
import { db } from "./db";
import { mkdirSync } from "fs";
import { join } from "path";
import { config } from "dotenv";
import { resolve } from "path";
import logger from "./logger";

// Load environment variables from .env file
const envPath = resolve(process.cwd(), '.env');
logger.info('Loading environment variables', { envPath });
config({ path: envPath });

// Ensure logs directory exists in production
if (process.env.NODE_ENV === 'production' && !process.env.VERCEL) {
  try {
    mkdirSync('logs', { recursive: true });
  } catch (error) {
    // Directory already exists or other error
  }
}

// Test database connection
async function testDatabaseConnection() {
  try {
    await db.execute('SELECT 1 as test');
    logger.info('Database connection successful');
  } catch (error) {
    logger.error(`Database connection failed: ${(error as Error)?.message || 'Unknown error'}`);
    process.exit(1);
  }
}

// In production, serve static assets FIRST before any middleware
// This prevents static assets from being processed by heavy middleware
function serveProductionAssets(app: Express) {
  if (process.env.NODE_ENV !== 'production') return;
  const distPath = resolve(process.cwd(), 'dist', 'public');

  // Serve static assets with optimized headers
  app.use('/assets', express.static(join(distPath, 'assets'), {
    maxAge: '1y', // Cache assets for 1 year
    etag: false,
    lastModified: false
  }));

  logger.info('Static assets serving configured for production', { distPath });
}

(async () => {
  try {
    const startTime = Date.now();
    logger.info('Server startup initiated');

    // Validate required environment variables and initialize the database connection
    await ensureServerReady();
    logger.info(`Database initialization completed in ${Date.now() - startTime}ms`);

    // Create the app and register routes
    const app = createApp({ beforeMiddleware: serveProductionAssets });
    const server = createServer(app);
    logger.info(`Route registration completed in ${Date.now() - startTime}ms`);

    // Test database connection after server is running (non-blocking for port opening)
    setImmediate(async () => {
      try {
        await testDatabaseConnection();
        logger.info(`Database connection test completed in ${Date.now() - startTime}ms`);
      } catch (error) {
        logger.error('Database connection test failed', { error: (error as Error)?.message || 'Unknown error' });
      }
    });

    // importantly only setup vite in development and after
    // setting up all the other routes so the catch-all route
    // doesn't interfere with the other routes
    const appEnv = app.get("env");
    logger.info('Checking environment for Vite setup', {
      appEnv,
      processEnv: process.env.NODE_ENV,
      willSetupVite: appEnv === "development"
    });

    if (appEnv === "development") {
      logger.info('Setting up Vite in development mode');
      await setupVite(app, server);
      logger.info('Vite setup completed');
    } else {
      logger.info('Serving static assets (production mode)');
      serveStatic(app);
    }

    // ALWAYS serve the app on port 5000
    // this serves both the API and the client.
    // It is the only port that is not firewalled.
    const port = 5000;

    const serverInstance = server.listen({
      port,
      host: "0.0.0.0",
      reusePort: process.platform === "linux", // Windows and macOS reject this option
    }, async () => {
      const totalStartupTime = Date.now() - startTime;
      logger.info(`Server successfully started on port ${port}`, {
        startupTime: `${totalStartupTime}ms`,
        environment: process.env.NODE_ENV
      });
      logger.info(`Health check available at http://0.0.0.0:${port}/health`);

      // Start balance updater background job
      try {
        const { startBalanceUpdater } = await import('./jobs/balanceUpdater');
        await startBalanceUpdater();
        logger.info('Balance updater background job started successfully');
      } catch (error) {
        logger.error('Failed to start balance updater:', {
          error: error instanceof Error ? error.message : String(error)
        });
      }

      // Start passport expiry background job
      try {
        const { startPassportExpiryJob } = await import('./jobs/passportExpiryJob');
        startPassportExpiryJob();
        logger.info('Passport expiry background job started successfully');
      } catch (error) {
        logger.error('Failed to start passport expiry job:', {
          error: error instanceof Error ? error.message : String(error)
        });
      }
    });

    // Graceful shutdown handling
    const gracefulShutdown = async (signal: string) => {
      logger.info(`Received ${signal}, initiating graceful shutdown...`);

      // Stop background jobs
      try {
        const { stopBalanceUpdater } = await import('./jobs/balanceUpdater');
        stopBalanceUpdater();
        const { stopPassportExpiryJob } = await import('./jobs/passportExpiryJob');
        stopPassportExpiryJob();
        logger.info('Background jobs stopped');
      } catch (error) {
        logger.error(`Error stopping background jobs: ${error}`);
      }

      serverInstance.close(() => {
        logger.info('HTTP server closed');
        process.exit(0);
      });

      // Force shutdown after 10 seconds
      setTimeout(() => {
        logger.error('Forcing shutdown after timeout');
        process.exit(1);
      }, 10000);
    };

    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));

    // Handle uncaught exceptions
    process.on('uncaughtException', (error) => {
      logger.error(`Uncaught Exception: ${error.message}`);
      logger.error(`Stack: ${error.stack}`);
      process.exit(1);
    });

    process.on('unhandledRejection', (reason, promise) => {
      logger.error(`Unhandled Rejection at: ${promise}, reason: ${reason}`);
      process.exit(1);
    });

  } catch (error) {
    logger.error(`Failed to start server: ${(error as Error)?.message || 'Unknown error'}`);
    process.exit(1);
  }
})();
