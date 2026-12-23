/**
 * Scheduled job routes, mounted at /api/cron and triggered by Vercel Cron (see vercel.json).
 * Vercel sends CRON_SECRET as `Authorization: Bearer <CRON_SECRET>`.
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import { runPassportExpiryCheck } from '../jobs/passportExpiryJob';
import { verifyBearerSecret } from '../lib/bearerAuth';

// Leaves room to respond before the 60s maxDuration set in vercel.json
const CRON_TIME_BUDGET_MS = 50_000;

const router = Router();

router.use((req: Request, res: Response, next: NextFunction) => {
  res.set('Cache-Control', 'no-store');
  if (!process.env.CRON_SECRET) {
    return res.status(503).json({ error: 'CRON_SECRET is not configured' });
  }
  if (!verifyBearerSecret(req.headers.authorization, process.env.CRON_SECRET)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
});

/** GET /api/cron/passport-expiry */
router.get('/passport-expiry', async (_req: Request, res: Response) => {
  const result = await runPassportExpiryCheck({ timeBudgetMs: CRON_TIME_BUDGET_MS });
  res.status(result.status === 'failed' ? 500 : 200).json(result);
});

export default router;
