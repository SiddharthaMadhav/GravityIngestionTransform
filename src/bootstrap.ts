import type pg from 'pg';
import type { Logger } from 'pino';
import { ensureTenant } from './db/tenants.js';
import { ingest } from './ingest/ingest.js';
import { loadBundled } from './ingest/payload.js';

export const HARBORVIEW = 'harborview';
export const TENANT2 = 'demo-aco-2';

/** Creates both tenants, and loads the supplied files into Harborview if asked. */
export async function bootstrap(
  pool: pg.Pool,
  logger: Logger,
  options: { seed: boolean; now: () => Date },
): Promise<void> {
  await ensureTenant(HARBORVIEW, pool, 'Harborview Health Partners ACO');
  await ensureTenant(TENANT2, pool, 'Second demo ACO'); // stays empty
  if (!options.seed) return;

  const result = await ingest(HARBORVIEW, pool, await loadBundled(), {
    trigger: 'startup',
    now: options.now,
  });
  logger.info({ tenant_id: HARBORVIEW, ...result }, 'seed complete');
}
