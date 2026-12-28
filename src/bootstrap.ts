import type pg from 'pg';
import type { Logger } from 'pino';
import { syncApiKeys, type Role } from './db/api-keys.js';
import { getStatus } from './db/status.js';
import { ensureTenant } from './db/tenants.js';
import { ingest } from './ingest/ingest.js';
import { loadBundled } from './ingest/payload.js';

export const HARBORVIEW = 'harborview';
export const TENANT2 = 'demo-aco-2';

export interface ApiKey {
  tenantId: string;
  role: Role;
  key: string | undefined;
}

/** Creates both tenants and their keys, and loads the supplied files into Harborview if asked. */
export async function bootstrap(
  pool: pg.Pool,
  logger: Logger,
  options: { seed: boolean; v1Enabled?: boolean; now: () => Date; keys: readonly ApiKey[] },
): Promise<void> {
  await ensureTenant(HARBORVIEW, pool, 'Harborview Health Partners ACO');
  await ensureTenant(TENANT2, pool, 'Second demo ACO'); // stays empty
  await syncApiKeys(pool, options.keys.flatMap((k) => (k.key ? [{ ...k, key: k.key }] : [])));
  if (!options.seed) return;

  const result = await ingest(HARBORVIEW, pool, await loadBundled({ v1Enabled: options.v1Enabled }), {
    trigger: 'startup',
    now: options.now,
  });
  const { data_warnings } = await getStatus(HARBORVIEW, pool); // counts by code only
  logger.info({ tenant_id: HARBORVIEW, ...result, data_warnings }, 'seed complete');
}
