import { Pool as NeonPool, neonConfig } from '@neondatabase/serverless';
import { drizzle as neonDrizzle } from 'drizzle-orm/neon-serverless';
import { Pool as PgPool } from 'pg';
import { drizzle as pgDrizzle } from 'drizzle-orm/node-postgres';
import ws from "ws";
import * as schema from "@shared/schema";
import logger from "./logger";

neonConfig.webSocketConstructor = ws;

// Database connection objects - populated after initialization
export let pool: NeonPool | PgPool;
export let db: ReturnType<typeof neonDrizzle> | ReturnType<typeof pgDrizzle>;

// On Vercel every function instance opens its own pool, so keep each one small
// and hand idle connections back quickly. Elsewhere the driver defaults apply.
const poolLimits = process.env.VERCEL
  ? { max: 5, idleTimeoutMillis: 5_000, connectionTimeoutMillis: 10_000 }
  : {};

// Without a listener, an idle connection dropped by the database (routine while
// a serverless instance is suspended) is thrown as an uncaught exception.
const logIdleClientError = (error: Error) => {
  logger.warn('Idle database connection closed', { error: error.message });
};

/**
 * Initialize database connection. Does nothing if it is already initialized.
 */
export async function initializeDatabase(): Promise<void> {
  if (isDatabaseInitialized()) return;

  try {
    // Get database URL directly from environment variable
    const databaseUrl = process.env.DATABASE_URL;

    if (!databaseUrl) {
      throw new Error("DATABASE_URL must be set in environment variables (.env file)");
    }

    logger.info('Initializing database connection', {
      environment: process.env.NODE_ENV,
      databaseType: databaseUrl.includes('neon.tech') ? 'neon' : 'postgresql'
    });

    // Determine if this is a Neon database URL or local PostgreSQL
    const isNeonDatabase = databaseUrl.includes('neon.tech') || databaseUrl.includes('aws.neon.tech');
    
    if (isNeonDatabase) {
      // Use Neon serverless driver for cloud databases
      const neonPool = new NeonPool({ connectionString: databaseUrl, ...poolLimits });
      neonPool.on('error', logIdleClientError);
      pool = neonPool;
      db = neonDrizzle({ client: neonPool, schema });
      logger.info('Database connection initialized successfully (Neon serverless)');
    } else {
      // Use standard PostgreSQL driver for any other PostgreSQL server
      const pgPool = new PgPool({ connectionString: databaseUrl, ...poolLimits });
      pgPool.on('error', logIdleClientError);
      pool = pgPool;
      db = pgDrizzle({ client: pgPool, schema });
      logger.info('Database connection initialized successfully (PostgreSQL)');
    }

  } catch (error) {
    logger.error('Failed to initialize database connection', { error: (error as Error)?.message || 'Unknown error' });
    throw error;
  }
}

/**
 * Check if database is initialized
 */
export function isDatabaseInitialized(): boolean {
  return pool !== undefined && db !== undefined;
}

/**
 * Get database connection (throws if not initialized)
 */
export function getDatabase() {
  if (!isDatabaseInitialized()) {
    throw new Error('Database not initialized. Call initializeDatabase() first.');
  }
  return { pool, db };
}