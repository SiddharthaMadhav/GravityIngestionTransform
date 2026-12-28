// Drives the service through normal use and every kind of failure we know of, then
// checks the captured logs against each real name, phone and mbr_id in the files.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { bootstrap, HARBORVIEW } from '../src/bootstrap.js';
import { buildApp } from '../src/http/app.js';
import { loadBundled } from '../src/ingest/payload.js';
import { createLogger } from '../src/logger.js';
import { captureLogs } from './helpers.js';
import { claimRow, memberRow, NOW, setup } from './ingest/helpers.js';

const ADMIN = 'b'.repeat(40);
const logs = captureLogs();
let db: Awaited<ReturnType<typeof setup>>;
let app: FastifyInstance;
let person: any;
let sensitive: string[];

beforeAll(async () => {
  const { member_pages } = await loadBundled();
  const people = member_pages.flatMap((p) => (p.schema_version === '2' ? [] : (p.data as any[])));
  const v2People = member_pages.flatMap((p) => (p.schema_version === '2' ? (p.members as any[]) : []));
  person = people[0];
  sensitive = [
    ...new Set(
      people.flatMap((m) => [m.mbr_id, m.mbr_id.slice(6), m.first_name, m.last_name, m.phone, m.phone.replace(/\D/g, '')])
        .concat(v2People.flatMap((m) => [m.member_id, m.given_name, m.family_name, m.phone_e164])),
    ),
  ].filter((s) => s !== '' && s !== 'N/A');

  db = await setup([]);
  const logger = createLogger(logs.stream);
  await bootstrap(db.pool, logger, {
    seed: true,
    now: () => NOW,
    keys: [{ tenantId: HARBORVIEW, role: 'admin', key: ADMIN }],
  });
  app = buildApp({ pool: db.pool, logger, now: () => NOW });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

/** Every sensitive value that appears as a whole word. */
const leaks = (text: string) =>
  sensitive.filter((s) =>
    new RegExp(`(?<![\\p{L}\\d])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\d])`, 'iu').test(text),
  );

test('the check itself notices a leak', () => {
  expect(sensitive.length).toBeGreaterThan(200);
  expect(leaks(`{"msg":"failed for ${person.last_name}"}`)).toEqual([person.last_name]);
  expect(leaks(`Key (mbr_id)=(${person.mbr_id}) exists`)).toContain(person.mbr_id);
});

test('no name, phone or mbr_id reaches the logs', async () => {
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown, extra = {}) => {
    const headers = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json', ...extra };
    const body = payload === undefined ? {} : { payload: typeof payload === 'string' ? payload : JSON.stringify(payload) };
    return (await app.inject({ method, url, headers, ...body })).statusCode;
  };
  const page = (...data: unknown[]) => ({ member_pages: [{ snapshot_date: '2026-12-21', data }] });
  const id = person.mbr_id;

  // Normal use
  expect(await call('POST', '/v1/ingest', { source: 'bundled' })).toBe(200);
  expect(await call('POST', '/v1/members/lookup', { mbr_id: id })).toBe(200);
  expect(await call('GET', '/v1/members?limit=100')).toBe(200);
  expect(await call('GET', '/v1/care-managers/alvarez-r/priorities')).toBe(200);
  expect(await call('POST', '/v1/ingest', { ...page({ ...person, risk_level: person.last_name }), claims: { data: [claimRow({ mbr_id: id, note: person.phone })] } })).toBe(200);

  // Bad requests that carry member data where it does not belong
  expect(await call('POST', '/v1/members/lookup', { mbr_id: `${id}x`, name: person.last_name })).toBe(400);
  expect(await call('POST', '/v1/members/lookup', `{"mbr_id": ${id}`)).toBe(400);
  expect(await call('POST', '/v1/members/lookup', person.phone, { 'content-type': 'text/x' })).toBe(415);
  expect(await call('GET', `/v1/members?last_name=${person.last_name}&mbr_id=${id}`)).toBe(400);
  expect(await call('GET', `/v1/members/${id}`)).toBe(404);
  expect(await call('GET', `/members/${person.last_name}/${id}`)).toBe(404);
  expect(await call('GET', `/v1/members/${id}%zz`)).toBe(400);
  expect(await call('GET', '/v1/members?limit=1', undefined, { authorization: `Bearer ${id}`, 'x-request-id': id })).toBe(401);
  expect(await call('GET', `/admin?q=${id}`)).toBe(200);

  // Database failures: Postgres puts the whole failing row in the error detail
  await db.pool.query(`ALTER TABLE golden_members ADD CONSTRAINT boom CHECK (sex <> 'boom')`);
  expect(await call('POST', '/v1/ingest', page(memberRow({ ...person, sex: 'boom', last_contact_at: '2026-12-27T00:00:00Z' })))).toBe(500);
  await db.pool.query('ALTER TABLE access_audit RENAME TO gone');
  expect(await call('POST', '/v1/members/lookup', { mbr_id: id })).toBe(500);
  await db.pool.query('ALTER TABLE gone RENAME TO access_audit');

  const text = logs.textWithoutIds();
  expect(text).toContain('"code":"23514"'); // the failures were logged, by code
  expect(text).toContain('"code":"42P01"');
  expect(leaks(text)).toEqual([]);
});

test('each request is logged with its ID, tenant, status and duration', () => {
  const line = logs
    .text()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .find((l) => l.route === '/v1/members/lookup' && l.status === 200);
  expect(line).toMatchObject({
    request_id: expect.any(String),
    tenant_id: HARBORVIEW,
    method: 'POST',
    duration_ms: expect.any(Number),
  });
});
