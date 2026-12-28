import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { isReady } from '../db/migrate.js';
import { HttpError } from './errors.js';

export function healthRoutes(app: FastifyInstance, pool: pg.Pool): void {
  app.get('/healthz', async () => ({ status: 'ok' }));

  app.get('/readyz', async (req) => {
    let ready = false;
    try {
      ready = await isReady(pool);
    } catch (err) {
      req.log.warn({ err }, 'readiness check failed');
    }
    if (!ready) throw new HttpError(503, 'not_ready', 'Database unreachable or migrations pending.');
    return { status: 'ready' };
  });
}
