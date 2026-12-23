import { storage } from '../storage';
import { getEnsSubdomainService } from '../lib/ensSubdomainService';
import { withTimeout } from '../lib/rateLimiter';
import logger from '../logger';

// Check interval: every hour
const CHECK_INTERVAL = 60 * 60 * 1000;

// A revocation waits for two mainnet receipts. Under a time budget, don't start one with less time left than this.
const MIN_REVOCATION_WINDOW_MS = 25 * 1000;

let intervalId: NodeJS.Timeout | null = null;
let isRunning = false;

export interface PassportExpiryOptions {
  /**
   * Stop before this many milliseconds have passed. Serverless callers need it
   * because the platform kills the function at its maximum duration. Members not
   * reached stay active and expired, so the next run picks them up.
   */
  timeBudgetMs?: number;
}

export interface PassportExpiryResult {
  /** `skipped` means another check was already running in this process. */
  status: 'completed' | 'skipped' | 'failed';
  expiredCount: number;
  revokedCount: number;
  failedCount: number;
  /** Expired members without a username, so there is no subdomain to revoke. */
  noUsernameCount: number;
  /** Expired members left for the next run because the time budget ran out. */
  remainingCount: number;
  durationMs: number;
}

/**
 * Find active members whose membership has expired and revoke their passports.
 * Calls ENS Registry to reclaim the subdomain, then updates DB status to passport_revoked.
 * Never throws: the outcome is in the returned summary.
 */
export async function runPassportExpiryCheck({ timeBudgetMs }: PassportExpiryOptions = {}): Promise<PassportExpiryResult> {
  const startTime = Date.now();
  const result: PassportExpiryResult = {
    status: 'completed',
    expiredCount: 0,
    revokedCount: 0,
    failedCount: 0,
    noUsernameCount: 0,
    remainingCount: 0,
    durationMs: 0,
  };

  if (isRunning) {
    logger.warn('Passport expiry check already in progress, skipping', {
      service: 'passportExpiryJob',
    });
    return { ...result, status: 'skipped' };
  }

  try {
    isRunning = true;

    logger.info('Starting passport expiry check', {
      service: 'passportExpiryJob',
    });

    const expiredMembers = await storage.getExpiredActivePassports();
    result.expiredCount = expiredMembers.length;

    if (expiredMembers.length === 0) {
      logger.info('Passport expiry check: no expired passports found', {
        service: 'passportExpiryJob',
      });
      result.durationMs = Date.now() - startTime;
      return result;
    }

    logger.info('Found expired passports to revoke', {
      service: 'passportExpiryJob',
      count: expiredMembers.length,
    });

    const ensService = getEnsSubdomainService();

    for (let index = 0; index < expiredMembers.length; index++) {
      const member = expiredMembers[index];
      if (!member.ipeUsername) {
        result.noUsernameCount++;
        logger.warn('Member has no ipeUsername, skipping revocation', {
          service: 'passportExpiryJob',
          memberId: member.id,
        });
        continue;
      }

      const timeLeft = timeBudgetMs === undefined ? undefined : timeBudgetMs - (Date.now() - startTime);
      if (timeLeft !== undefined && timeLeft < MIN_REVOCATION_WINDOW_MS) {
        result.remainingCount = expiredMembers.length - index;
        logger.warn('Passport expiry check out of time, leaving the rest for the next run', {
          service: 'passportExpiryJob',
          remainingCount: result.remainingCount,
        });
        break;
      }

      try {
        const revocation = ensService.revokeSubdomain(member.ipeUsername);
        const txHash = timeLeft === undefined
          ? await revocation
          : await withTimeout(revocation, timeLeft, 'Passport revocation');
        await storage.revokePassport(member.id);
        result.revokedCount++;

        logger.info('Passport revoked for expired member', {
          service: 'passportExpiryJob',
          memberId: member.id,
          ipeUsername: member.ipeUsername,
          txHash,
        });
      } catch (error) {
        result.failedCount++;
        logger.error('Failed to revoke passport for member', {
          service: 'passportExpiryJob',
          memberId: member.id,
          ipeUsername: member.ipeUsername,
          error: error instanceof Error ? error.message : String(error),
        });
        // Continue processing remaining members — don't abort the whole batch
      }
    }

    result.durationMs = Date.now() - startTime;
    logger.info('Passport expiry check completed', {
      service: 'passportExpiryJob',
      ...result,
    });
    return result;
  } catch (error) {
    logger.error('Passport expiry check job failed', {
      service: 'passportExpiryJob',
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    return { ...result, status: 'failed', durationMs: Date.now() - startTime };
  } finally {
    isRunning = false;
  }
}

/**
 * Start the passport expiry background job.
 * Runs immediately on startup, then every hour. Only for the long-running
 * server: on Vercel, a cron job calls GET /api/cron/passport-expiry instead.
 */
export function startPassportExpiryJob(): void {
  if (intervalId) {
    logger.warn('Passport expiry job already running', {
      service: 'passportExpiryJob',
    });
    return;
  }

  logger.info('Starting passport expiry background job', {
    service: 'passportExpiryJob',
    interval: `${CHECK_INTERVAL / 1000}s`,
  });

  // Run immediately on startup
  runPassportExpiryCheck().catch((error) => {
    logger.error('Unhandled error in initial passport expiry check', {
      service: 'passportExpiryJob',
      error: error instanceof Error ? error.message : String(error),
    });
  });

  // Then run on interval
  intervalId = setInterval(() => {
    runPassportExpiryCheck().catch((error) => {
      logger.error('Unhandled error in passport expiry check interval', {
        service: 'passportExpiryJob',
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }, CHECK_INTERVAL);

  logger.info('Passport expiry job started successfully', {
    service: 'passportExpiryJob',
  });
}

/**
 * Stop the passport expiry background job.
 */
export function stopPassportExpiryJob(): void {
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
    logger.info('Passport expiry job stopped', {
      service: 'passportExpiryJob',
    });
  }
}

/**
 * Get the current status of the passport expiry job.
 */
export function getPassportExpiryJobStatus() {
  return {
    isActive: intervalId !== null,
    isRunning,
    checkInterval: CHECK_INTERVAL,
  };
}
