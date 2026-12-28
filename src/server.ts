import { bootstrap, HARBORVIEW, TENANT2 } from './bootstrap.js';
import { loadConfig } from './config.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { buildApp } from './http/app.js';
import { createLogger } from './logger.js';

const logger = createLogger();
const config = loadConfig(process.env);
const pool = createPool(config.DATABASE_URL, logger);
const app = buildApp({ pool, logger, sessionSecret: config.SESSION_SECRET });
if (!config.SESSION_SECRET) logger.warn('SESSION_SECRET is not set, so /admin is off');

let stopping = false;
async function stop(exitCode: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  await app.close();
  await pool.end();
  process.exit(exitCode);
}
// Node would print the raw error, which can quote member data. Log it safely instead.
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'unexpected error');
  void stop(1);
});
process.on('SIGTERM', () => void stop(0));
process.on('SIGINT', () => void stop(0));

try {
  // Listen first: /healthz answers during startup while /readyz stays 503.
  await app.listen({ host: '0.0.0.0', port: config.PORT });
  const applied = await migrate(pool);
  logger.info({ applied }, 'migrations complete');
  await bootstrap(pool, logger, {
    seed: config.SEED_ON_START,
    now: () => new Date(),
    keys: [
      { tenantId: HARBORVIEW, role: 'agent', key: config.HARBORVIEW_AGENT_KEY },
      { tenantId: HARBORVIEW, role: 'admin', key: config.HARBORVIEW_ADMIN_KEY },
      { tenantId: TENANT2, role: 'agent', key: config.TENANT2_AGENT_KEY },
    ],
  });
} catch (err) {
  // Exit so the platform restarts us, for example when Postgres is not up yet.
  logger.fatal({ err }, 'startup failed');
  await stop(1);
}
