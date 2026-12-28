import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { HARBORVIEW } from '../bootstrap.js';
import { getStatus } from '../db/status.js';
import { ingest } from '../ingest/ingest.js';
import { hasV1Pages, loadBundled, payloadSchema } from '../ingest/payload.js';
import { authOf, requireRole } from './auth.js';
import { HttpError } from './errors.js';
import { parse } from './validate.js';

const MAX_INGEST_BYTES = 10 * 1024 * 1024; // about 20,000 member rows

const bundledBody = z.strictObject({ source: z.literal('bundled') });

export function adminRoutes(
  app: FastifyInstance,
  pool: pg.Pool,
  now: () => Date,
  v1Enabled: boolean,
): void {
  app.addHook('onRequest', requireRole(pool, 'admin'));

  app.post('/v1/ingest', { bodyLimit: MAX_INGEST_BYTES }, async (req) => {
    const { tenantId } = authOf(req);
    const body = parse(z.looseObject({}), req.body);

    if ('source' in body) {
      parse(bundledBody, body);
      // The bundled files are Harborview's data, so no other tenant may load them.
      if (tenantId !== HARBORVIEW) {
        throw new HttpError(403, 'forbidden', 'The bundled files belong to another tenant.');
      }
      return ingest(tenantId, pool, await loadBundled({ v1Enabled }), { trigger: 'bundled', now });
    }
    if (!('member_pages' in body) && !('claims' in body)) {
      throw new HttpError(400, 'invalid_request', 'Send source, member_pages or claims.');
    }
    const payload = parse(payloadSchema, body);
    // Refused, not skipped, so the sender knows that nothing was stored.
    if (!v1Enabled && hasV1Pages(payload)) {
      throw new HttpError(400, 'v1_disabled', 'Schema v1 member pages are no longer accepted.');
    }
    return ingest(tenantId, pool, payload, { trigger: 'request', now });
  });

  app.get('/v1/admin/status', async (req) => getStatus(authOf(req).tenantId, pool));
}
