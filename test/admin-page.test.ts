import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { bootstrap, HARBORVIEW } from '../src/bootstrap.js';
import { buildApp } from '../src/http/app.js';
import { createLogger } from '../src/logger.js';
import { captureLogs } from './helpers.js';
import { memberRow, NOW, send, setup } from './ingest/helpers.js';

let db: Awaited<ReturnType<typeof setup>>;
let app: FastifyInstance;

beforeAll(async () => {
  db = await setup([]);
  const logger = createLogger(captureLogs().stream);
  await bootstrap(db.pool, logger, { seed: true, now: () => NOW, keys: [] });
  app = buildApp({ pool: db.pool, logger, now: () => NOW });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

test('the page opens without a key and shows the counts, but no member data', async () => {
  const res = await app.inject('/admin');
  expect(res.statusCode).toBe(200);
  expect(res.headers['content-type']).toContain('text/html');
  for (const text of ['Last attempt', 'Last success', '>114<', '>104<', '>98<', '>27<']) {
    expect(res.body).toContain(text);
  }
  const { rows } = await db.pool.query('SELECT mbr_id, last_name, phone FROM golden_members');
  for (const m of rows) {
    expect(res.body).not.toContain(m.mbr_id);
    expect(res.body).not.toContain(m.last_name);
    if (m.phone) expect(res.body).not.toContain(m.phone);
  }
});

test('only the page is open: ingest and the JSON status still need a key', async () => {
  const ingest = { method: 'POST', url: '/v1/ingest', payload: { source: 'bundled' } } as const;
  expect((await app.inject(ingest)).statusCode).toBe(401);
  expect((await app.inject('/v1/admin/status')).statusCode).toBe(401);
});

test('text the vendor puts in a gap code is counted, never shown', async () => {
  await send(db.pool, { tenant: HARBORVIEW, members: [memberRow({ open_gaps: ['Jane Doe', '<script>'] })] });
  const res = await app.inject('/admin');
  expect(res.body).not.toMatch(/Jane Doe|script/);
  expect(res.body).toContain('<th scope="row">Other</th><td>2</td>');
});
