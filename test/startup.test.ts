// Starts the real server process, so the environment variables, migrations, seed and
// readiness check are tested together.
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createTestDatabase } from './helpers.js';

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let server: ChildProcess | undefined;

beforeEach(async () => {
  db = await createTestDatabase();
});
afterEach(async () => {
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server?.once('exit', resolve));
    server.kill();
    await exited;
  }
  await db.drop();
});

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function until(what: string, check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (server?.exitCode !== null) throw new Error(`server exited while waiting for ${what}`);
    if (await check().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`timed out waiting for ${what}`);
}

test.each([
  ['false', { received: 8, golden: 7, sources: ['atlasyn-v2'] }],
  ['true', { received: 120, golden: 114, sources: ['atlasyn-v1', 'atlasyn-v2'] }],
])('starting an empty database with INGEST_V1_ENABLED=%s', async (flag, expected) => {
  const port = await freePort();
  server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    stdio: 'ignore',
    env: {
      ...process.env,
      DATABASE_URL: db.pool.options.connectionString,
      PORT: String(port),
      SEED_ON_START: 'true',
      INGEST_V1_ENABLED: flag,
    },
  });

  await until('readiness', async () => (await fetch(`http://127.0.0.1:${port}/readyz`)).status === 200);
  const run = async () =>
    (await db.pool.query('SELECT status, members_received, members_rejected, claims_inserted FROM ingest_runs')).rows;
  await until('the seed', async () => (await run())[0]?.status === 'succeeded');

  expect(await run()).toEqual([
    { status: 'succeeded', members_received: expected.received, members_rejected: 0, claims_inserted: 8 },
  ]);
  const { rows } = await db.pool.query(
    `SELECT (SELECT count(*)::int FROM golden_members) AS golden,
            array(SELECT DISTINCT source FROM member_versions ORDER BY source) AS sources`,
  );
  expect(rows).toEqual([{ golden: expected.golden, sources: expected.sources }]);
  expect((await fetch(`http://127.0.0.1:${port}/readyz`)).status).toBe(200);
});
