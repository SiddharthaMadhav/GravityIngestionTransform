import pg from 'pg';
import type { Logger } from 'pino';

export function createPool(databaseUrl: string, logger: Logger): pg.Pool {
  const pool = new pg.Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000 });
  // Without a listener, a dropped idle connection would crash the process.
  pool.on('error', (err) => logger.error({ err }, 'idle database connection failed'));
  return pool;
}
