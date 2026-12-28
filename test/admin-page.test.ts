import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { bootstrap, HARBORVIEW } from '../src/bootstrap.js';
import { syncApiKeys } from '../src/db/api-keys.js';
import { buildApp } from '../src/http/app.js';
import { createLogger } from '../src/logger.js';
import { captureLogs } from './helpers.js';
import { memberRow, NOW, send, setup } from './ingest/helpers.js';

const ADMIN = 'b'.repeat(40);
const AGENT = 'a'.repeat(40);
const SECRET = 's'.repeat(40);
const MINUTE = 60_000;
const KEYS = [
  { tenantId: HARBORVIEW, role: 'agent' as const, key: AGENT },
  { tenantId: HARBORVIEW, role: 'admin' as const, key: ADMIN },
];

const logs = captureLogs();
let db: Awaited<ReturnType<typeof setup>>;
let app: FastifyInstance;
let time = NOW.getTime();

beforeAll(async () => {
  db = await setup([]);
  const logger = createLogger(logs.stream);
  await bootstrap(db.pool, logger, { seed: true, now: () => NOW, keys: KEYS });
  app = buildApp({ pool: db.pool, logger, now: () => new Date(time), sessionSecret: SECRET });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});
beforeEach(() => {
  time = NOW.getTime();
});

const login = (key: string) =>
  app.inject({
    method: 'POST',
    url: '/admin/login',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ key }).toString(),
  });
const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0]!;
const open = (cookie?: string) => app.inject({ url: '/admin', headers: cookie ? { cookie } : {} });

test('without a session only the sign-in form is shown', async () => {
  const res = await open();
  expect(res.statusCode).toBe(401);
  expect(res.body).toContain('Admin key');
  expect(res.body).not.toContain('Last attempt');
});

test('signing in sets a locked-down cookie that does not contain the key', async () => {
  const res = await login(ADMIN);
  expect(res.statusCode).toBe(303);
  expect(res.headers.location).toBe('/admin');
  const cookie = String(res.headers['set-cookie']);
  for (const part of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Max-Age=900']) expect(cookie).toContain(part);
  expect(cookie).not.toContain(ADMIN);
});

test('the page shows the same numbers as the JSON status and no member data', async () => {
  const res = await open(cookieOf(await login(ADMIN)));
  expect(res.statusCode).toBe(200);
  expect(res.headers['cache-control']).toBe('no-store');
  for (const text of ['Last attempt', 'Last success', '>112<', '>104<', '>96<', '>25<']) {
    expect(res.body).toContain(text);
  }
  expect(res.body).not.toMatch(/SYN-M|Gutierrez|\(303\)/);
});

test.each([AGENT, 'wrong', ''])('key %j cannot sign in', async (key) => {
  const res = await login(key);
  expect(res.statusCode).toBe(401);
  expect(res.headers['set-cookie']).toBeUndefined();
});

test('the session ends after 15 minutes without activity, and each visit extends it', async () => {
  const first = cookieOf(await login(ADMIN));
  time += 14 * MINUTE;
  const second = cookieOf(await open(first));
  time += 14 * MINUTE; // 28 minutes in, but active
  expect((await open(second)).statusCode).toBe(200);
  expect((await open(first)).statusCode).toBe(401);
  time += MINUTE;
  expect((await open(second)).statusCode).toBe(401);
});

test('a cookie that was changed or signed with another secret is refused', async () => {
  const cookie = cookieOf(await login(ADMIN));
  const [name, value] = cookie.split('=') as [string, string];
  const [keyId, expires, signature] = value.split('.');
  expect((await open(`${name}=${keyId}.${Number(expires) + 1}.${signature}`)).statusCode).toBe(401);
  expect((await open(`${name}=${keyId}.${expires}.`)).statusCode).toBe(401);
  expect((await open(`${name}=junk`)).statusCode).toBe(401);

  const other = buildApp({
    pool: db.pool,
    logger: createLogger(captureLogs().stream),
    now: () => new Date(time),
    sessionSecret: 'x'.repeat(40),
  });
  expect((await other.inject({ url: '/admin', headers: { cookie } })).statusCode).toBe(401);
  await other.close();
});

test('signing out clears the cookie', async () => {
  const res = await app.inject({ method: 'POST', url: '/admin/logout' });
  expect(res.statusCode).toBe(303);
  expect(String(res.headers['set-cookie'])).toMatch(/^__Host-admin_session=; Max-Age=0/);
});

test('the session cookie does not work on the API', async () => {
  const cookie = cookieOf(await login(ADMIN));
  expect((await app.inject({ url: '/v1/admin/status', headers: { cookie } })).statusCode).toBe(401);
});

test('text from the source files is escaped', async () => {
  await send(db.pool, { tenant: HARBORVIEW, members: [memberRow({ open_gaps: ['<script>alert(1)</script>'] })] });
  const res = await open(cookieOf(await login(ADMIN)));
  expect(res.body).not.toContain('<script>');
  expect(res.body).toContain('&#60;script&#62;');
});

test('retiring the key ends its sessions', async () => {
  const cookie = cookieOf(await login(ADMIN));
  await syncApiKeys(db.pool, KEYS.filter((k) => k.role === 'agent'));
  expect((await open(cookie)).statusCode).toBe(401);
  await syncApiKeys(db.pool, KEYS);
});

test('without SESSION_SECRET there is no admin page', async () => {
  const off = buildApp({ pool: db.pool, logger: createLogger(captureLogs().stream) });
  expect((await off.inject('/admin')).statusCode).toBe(404);
  await off.close();
});

test('the key and the cookie are never logged', () => {
  expect(logs.text()).toContain('"route":"/admin/login"');
  expect(logs.text()).not.toMatch(/bbbbbbbb|aaaaaaaa|admin_session/);
});
