import pg from 'pg';
import type { Logger } from 'pino';

export function createPool(databaseUrl: string, logger: Logger): pg.Pool {
  const pool = new pg.Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000 });
  // Without a listener, a dropped idle connection would crash the process.
  pool.on('error', (err) => logger.error({ err }, 'idle database connection failed'));
  return pool;
}

export async function withTransaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let failed = true;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    failed = false;
    return result;
  } finally {
    // After a failure, close the connection: Postgres then rolls everything back.
    client.release(failed);
  }
}
