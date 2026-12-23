/**
 * Vercel function entry point.
 *
 * `npm run build:api` bundles this file into dist/server/vercel.mjs, which
 * api/index.ts re-exports. It has to export the Express app itself: Vercel's
 * Node.js runtime skips its req/res helpers for apps that have a listen()
 * method, which leaves the request stream untouched for express.json().
 */
import { createApp, ensureServerReady } from "./app";
import logger from "./logger";

const app = createApp({
  beforeMiddleware: (app) => {
    // Vercel's proxy overwrites X-Forwarded-For with the client address, so one hop can be trusted.
    app.set("trust proxy", 1);

    // There is no startup phase: the first request of each instance runs it.
    app.use(async (_req, res, next) => {
      try {
        await ensureServerReady();
      } catch (error) {
        logger.error("Cold start failed", { error: error instanceof Error ? error.message : String(error) });
        res.status(503).set("Retry-After", "5").json({
          error: "Service temporarily unavailable",
          status: 503,
          timestamp: new Date().toISOString(),
        });
        return;
      }
      next();
    });
  },
});

// The CDN serves the client, so anything unmatched here is an unknown API path.
app.use((_req, res) => {
  res.status(404).json({ error: "API endpoint not found" });
});

export default app;
