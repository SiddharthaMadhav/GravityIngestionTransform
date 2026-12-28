import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { bootstrap, HARBORVIEW, TENANT2 } from '../src/bootstrap.js';
import { syncApiKeys } from '../src/db/api-keys.js';
import { rankWorklist } from '../src/domain/priority.js';
import { buildApp } from '../src/http/app.js';
import { createLogger } from '../src/logger.js';
import { captureLogs } from './helpers.js';
import { claimRow, memberRow, NOW, prefs, setup } from './ingest/helpers.js';

const KEYS = {
  agent: 'a'.repeat(40),
  admin: 'b'.repeat(40),
  agent2: 'c'.repeat(40),
  admin2: 'd'.repeat(40), // for tests only; the real second tenant has no admin key
};
const ALL_KEYS = [
  { tenantId: HARBORVIEW, role: 'agent' as const, key: KEYS.agent },
  { tenantId: HARBORVIEW, role: 'admin' as const, key: KEYS.admin },
  { tenantId: TENANT2, role: 'agent' as const, key: KEYS.agent2 },
  { tenantId: TENANT2, role: 'admin' as const, key: KEYS.admin2 },
];

const logs = captureLogs();
let db: Awaited<ReturnType<typeof setup>>;
let app: FastifyInstance;

beforeAll(async () => {
  db = await setup([]);
  const logger = createLogger(logs.stream);
  await bootstrap(db.pool, logger, { seed: true, now: () => NOW, keys: ALL_KEYS });
  let ms = NOW.getTime();
  app = buildApp({ pool: db.pool, logger, now: () => new Date(++ms) }); // ticks, so runs have an order
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

type Who = keyof typeof KEYS;
const headers = (who: Who) => ({ authorization: `Bearer ${KEYS[who]}` });
const get = (url: string, who: Who = 'agent') => app.inject({ method: 'GET', url, headers: headers(who) });
const post = (url: string, payload: object, who: Who = 'agent') =>
  app.inject({ method: 'POST', url, payload, headers: headers(who) });
const lookup = (mbr_id: string, who: Who = 'agent') => post('/v1/members/lookup', { mbr_id }, who);

/** Follows next_cursor to the end. */
async function searchAll(query = '', who: Who = 'agent') {
  const found: any[] = [];
  let cursor: string | null = null;
  do {
    const res: any = await get(`/v1/members?limit=30${query}${cursor ? `&cursor=${cursor}` : ''}`, who);
    expect(res.statusCode).toBe(200);
    found.push(...res.json().data);
    cursor = res.json().next_cursor;
  } while (cursor);
  return found;
}

describe('auth', () => {
  const routes = [
    ['POST', '/v1/members/lookup'],
    ['GET', '/v1/members'],
    ['GET', '/v1/members/00000000-0000-4000-8000-000000000000'],
    ['GET', '/v1/care-managers'],
    ['GET', '/v1/care-managers/alvarez-r/priorities'],
    ['POST', '/v1/ingest'],
    ['GET', '/v1/admin/status'],
  ] as const;

  test.each(routes)('%s %s needs a valid key', async (method, url) => {
    for (const authorization of [undefined, 'Bearer wrong', `Basic ${KEYS.agent}`, KEYS.agent]) {
      const res = await app.inject({ method, url, headers: authorization ? { authorization } : {} });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('unauthorized');
    }
  });

  test('an agent key cannot use admin routes', async () => {
    expect((await post('/v1/ingest', { source: 'bundled' })).statusCode).toBe(403);
    expect((await get('/v1/admin/status')).statusCode).toBe(403);
  });

  test('an admin key can use agent routes', async () => {
    expect((await get('/v1/care-managers', 'admin')).statusCode).toBe(200);
  });

  test('keys are stored only as hashes, and changing one retires the old key', async () => {
    const other = await setup([HARBORVIEW]);
    const app2 = buildApp({ pool: other.pool, logger: createLogger(captureLogs().stream) });
    const tryKey = async (key: string) =>
      (await app2.inject({ url: '/v1/care-managers', headers: { authorization: `Bearer ${key}` } })).statusCode;

    await syncApiKeys(other.pool, [{ tenantId: HARBORVIEW, role: 'agent', key: 'old'.repeat(12) }]);
    const stored = await other.pool.query('SELECT k::text AS row FROM api_keys k');
    expect(stored.rows[0].row).not.toContain('oldold');
    expect(await tryKey('old'.repeat(12))).toBe(200);

    await syncApiKeys(other.pool, [{ tenantId: HARBORVIEW, role: 'agent', key: 'new'.repeat(12) }]);
    expect(await tryKey('old'.repeat(12))).toBe(401);
    expect(await tryKey('new'.repeat(12))).toBe(200);
    await app2.close();
    await other.drop();
  });
});

describe('lookup', () => {
  test('by mbr_id and by member_ref return the same record, never cached', async () => {
    const byId = await lookup('SYN-M-864289');
    expect(byId.statusCode).toBe(200);
    expect(byId.headers['cache-control']).toBe('no-store');
    expect(byId.json()).toMatchObject({
      mbr_id: 'SYN-M-864289',
      care_manager: { id: 'alvarez-r', display_name: 'Alvarez R.' },
      contactable: true,
      contact_block_reasons: [],
      record_source: { source: 'atlasyn-v1', snapshot_date: '2026-12-21' },
    });
    const byRef = await get(`/v1/members/${byId.json().member_ref}`);
    expect(byRef.json()).toEqual(byId.json());
  });

  test('an unknown member or a malformed member_ref is 404', async () => {
    expect((await lookup('SYN-M-000000')).statusCode).toBe(404);
    expect((await get('/v1/members/00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
    expect((await get('/v1/members/SYN-M-864289')).statusCode).toBe(404);
  });

  test.each([{}, { mbr_id: 'SYN-M-1' }, { mbr_id: 5 }, { mbr_id: 'SYN-M-864289', tenant_id: TENANT2 }])(
    'body %j is refused without repeating it',
    async (body) => {
      const res = await post('/v1/members/lookup', body);
      expect(res.statusCode).toBe(400);
      expect(res.body).not.toMatch(/SYN-M|demo-aco/);
    },
  );
});

describe('search', () => {
  test('pages through every member exactly once', async () => {
    const all = await searchAll();
    expect(all).toHaveLength(114);
    expect(new Set(all.map((m) => m.mbr_id)).size).toBe(114);
  });

  test('filters combine', async () => {
    const cbp = await searchAll('&gap=CBP');
    expect(cbp).toHaveLength(98); // effective gaps, after claims
    const some = await searchAll('&care_manager_id=engstrom-k&risk_level=Very%20High&contactable=true');
    expect(some.length).toBeGreaterThan(0);
    for (const m of some) {
      expect(m).toMatchObject({ care_manager: { id: 'engstrom-k' }, risk_level: 'Very High', contactable: true });
    }
  });

  test('blocked members are returned, flagged, and without a way to reach them', async () => {
    const blocked = await searchAll('&contactable=false');
    expect(blocked).toHaveLength(10);
    for (const m of blocked) {
      expect(m).toMatchObject({ phone: null, allowed_channels: [] });
      expect(m.contact_block_reasons).toContain(m.mbr_id === 'SYN-M-900102' ? 'deceased' : 'do_not_contact');
      expect((await lookup(m.mbr_id)).json()).toEqual(m);
    }
  });

  test.each([
    'limit=0',
    'limit=101',
    'limit=x',
    'cursor=abc',
    'contactable=yes',
    'risk_level=Extreme',
    'gap=%00',
    'gap=CBP&gap=BCS-E',
    'mbr_id=SYN-M-864289',
    'last_name=Gutierrez',
  ])('%s is refused without repeating it', async (query) => {
    const res = await get(`/v1/members?${query}`);
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toMatch(/SYN-M|Gutierrez/);
  });
});

describe('care managers and priorities', () => {
  const expected = [
    ['alvarez-r', 'Alvarez R.', 16, ['SYN-M-864289', 'SYN-M-160053', 'SYN-M-044604']],
    ['brooks-t', 'Brooks T.', 19, ['SYN-M-381712', 'SYN-M-372299', 'SYN-M-225340']],
    ['engstrom-k', 'Engström K.', 16, ['SYN-M-177150', 'SYN-M-422610', 'SYN-M-656460']],
    ['gomez-l', 'Gomez L.', 18, ['SYN-M-989005', 'SYN-M-216327', 'SYN-M-091947']],
    ['huang-j', 'Huang J.', 15, ['SYN-M-116515', 'SYN-M-373635', 'SYN-M-342879']],
    ['jackson-d', 'Jackson D.', 17, ['SYN-M-542664', 'SYN-M-134449', 'SYN-M-996545']],
  ] as const;

  test('lists the care managers with their worklist counts', async () => {
    const res = await get('/v1/care-managers');
    expect(res.json().data).toEqual(
      expected.map(([id, display_name, worklist_count]) => ({ id, display_name, worklist_count })),
    );
  });

  test.each(expected)('priority list for %s', async (id, _name, total, firstThree) => {
    const res = (await get(`/v1/care-managers/${id}/priorities?limit=100`)).json();
    expect(res.total).toBe(total);
    expect(res.data.map((d: any) => d.rank)).toEqual([...Array(total).keys()].map((i) => i + 1));
    expect(res.data.slice(0, 3).map((d: any) => d.member.mbr_id)).toEqual(firstThree);
    for (const d of res.data) {
      expect(d.member.contactable).toBe(true);
      expect(d.member.open_gaps.length).toBeGreaterThan(0);
      expect(d.priority_reason).toMatch(/open gap.*risk;.*contacted/);
    }
  });

  test('the SQL order is exactly the domain order', async () => {
    const all = (await searchAll()).map((m) => ({
      mbrId: m.mbr_id,
      careManagerId: m.care_manager.id,
      contactable: m.contactable,
      openGaps: m.open_gaps,
      riskLevel: m.risk_level,
      lastContactAt: m.last_contact_at && new Date(m.last_contact_at),
    }));
    for (const [id] of expected) {
      const { rows } = await db.pool.query(
        `SELECT mbr_id FROM golden_members
         WHERE tenant_id = $1 AND care_manager_id = $2 AND contactable AND open_gap_count > 0
         ORDER BY open_gap_count DESC, risk_rank, last_contact_at NULLS FIRST, mbr_id`,
        [HARBORVIEW, id],
      );
      expect(rows.map((r) => r.mbr_id)).toEqual(rankWorklist(all, id).map((m) => m.mbrId));
    }
  });

  test('limit keeps the top of the list; total stays the full count', async () => {
    const res = (await get('/v1/care-managers/brooks-t/priorities?limit=2')).json();
    expect(res.data.map((d: any) => d.member.mbr_id)).toEqual(['SYN-M-381712', 'SYN-M-372299']);
    expect(res.total).toBe(19);
  });

  test.each(['nobody', 'Alvarez%20R.', '%00'])('care manager %s is 404', async (id) => {
    expect((await get(`/v1/care-managers/${id}/priorities`)).statusCode).toBe(404);
  });
});

describe('audit', () => {
  test('one row per member returned, with who, what and when', async () => {
    const audited = async (res: { json(): any }, url: string) => {
      const { rows } = await db.pool.query(
        'SELECT * FROM access_audit WHERE tenant_id = $1 ORDER BY audit_id DESC LIMIT $2',
        [HARBORVIEW, 7],
      );
      return { rows, body: res.json(), url };
    };
    const { rows, body } = await audited(await get('/v1/members?limit=7'), 'search');
    expect(rows.map((r) => r.member_ref).sort()).toEqual(body.data.map((m: any) => m.member_ref));
    expect(new Set(rows.map((r) => r.request_id)).size).toBe(1);
    expect(rows[0]).toMatchObject({ action: 'member.search', key_id: expect.any(String), at: expect.any(Date) });
  });

  test.each([
    ['member.lookup', () => lookup('SYN-M-864289'), 1],
    ['member.read', async () => get(`/v1/members/${(await lookup('SYN-M-864289')).json().member_ref}`), 1],
    ['priorities.list', () => get('/v1/care-managers/huang-j/priorities?limit=5'), 5],
  ] as const)('%s is audited', async (action, call, added) => {
    const count = async () =>
      (await db.pool.query('SELECT count(*)::int AS n FROM access_audit WHERE action = $1', [action])).rows[0].n;
    const before = await count();
    expect((await call()).statusCode).toBe(200);
    expect(await count()).toBe(before + added);
  });

  test('if the audit cannot be written, no member data is returned', async () => {
    await db.pool.query('ALTER TABLE access_audit RENAME TO access_audit_gone');
    const res = await lookup('SYN-M-864289');
    await db.pool.query('ALTER TABLE access_audit_gone RENAME TO access_audit');
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('SYN-M');
  });
});

describe('ingest and status', () => {
  test('ingesting the bundled files again changes nothing', async () => {
    const res = await post('/v1/ingest', { source: 'bundled' }, 'admin');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      members: { received: 120, inserted: 0, unchanged: 120, rejected: 0 },
      claims: { received: 8, inserted: 0, updated: 0, unchanged: 8, rejected: 0 },
      golden_records_changed: 0,
    });
  });

  test.each([
    {},
    { source: 'other' },
    { source: 'bundled', tenant_id: TENANT2 },
    { member_pages: 'x' },
    { member_pages: [{ snapshot_date: '2026-02-30', data: [] }] },
    { claims: { data: {} } },
  ])('body %j is refused', async (body) => {
    expect((await post('/v1/ingest', body, 'admin')).statusCode).toBe(400);
  });

  test('status shows the counts for the supplied files', async () => {
    const res = await get('/v1/admin/status', 'admin');
    expect(res.json()).toMatchObject({
      members: { total: 114, contactable: 104, not_contactable: 10, blocked_by_reason: { do_not_contact: 9, deceased: 1 } },
      open_gaps: { 'CBP': 98, 'BCS-E': 27 },
      claims: { total: 8, unmatched: 0 },
      rejected_rows: { total: 0 },
      data_warnings: { last_contact_after_snapshot: 2, name_mismatch: 5 },
      last_attempt: { status: 'succeeded', error_code: null },
    });
  });
});

describe('tenant isolation', () => {
  test('the second tenant sees none of the Harborview data', async () => {
    const ref = (await lookup('SYN-M-864289')).json().member_ref;
    expect((await lookup('SYN-M-864289', 'agent2')).statusCode).toBe(404);
    expect((await get(`/v1/members/${ref}`, 'agent2')).statusCode).toBe(404);
    expect((await get('/v1/care-managers/alvarez-r/priorities', 'agent2')).statusCode).toBe(404);
    expect((await get('/v1/care-managers', 'agent2')).json().data).toEqual([]);
    expect(await searchAll('', 'agent2')).toEqual([]);
    expect((await get('/v1/admin/status', 'admin2')).json()).toMatchObject({
      members: { total: 0 },
      last_attempt: null,
      last_success: null,
    });
  });

  test('a tenant cannot be chosen by header, and cannot load the Harborview files', async () => {
    const res = await app.inject({
      url: '/v1/members',
      headers: { ...headers('agent2'), 'x-tenant-id': HARBORVIEW, tenant: HARBORVIEW },
    });
    expect(res.json().data).toEqual([]);
    expect((await post('/v1/ingest', { source: 'bundled' }, 'admin2')).statusCode).toBe(403);
  });

  // Last, because these add data to the second tenant.
  test('the same mbr_id in both tenants stays separate', async () => {
    const res = await post(
      '/v1/ingest',
      {
        member_pages: [
          {
            snapshot_date: '2026-12-21',
            data: [memberRow({ mbr_id: 'SYN-M-864289', first_name: 'Other', contact_prefs: prefs(true) }), { mbr_id: 'bad' }],
          },
        ],
        claims: { data: [claimRow({ mbr_id: 'SYN-M-999999' })] },
      },
      'admin2',
    );
    expect(res.json()).toMatchObject({ members: { inserted: 1, rejected: 1 }, claims: { inserted: 1 } });

    const [ours, theirs] = [(await lookup('SYN-M-864289')).json(), (await lookup('SYN-M-864289', 'agent2')).json()];
    expect(theirs).toMatchObject({ first_name: 'Other', contactable: false });
    expect(ours).toMatchObject({ contactable: true });
    expect(ours.first_name).not.toBe('Other');
    expect(theirs.member_ref).not.toBe(ours.member_ref);
    expect((await get(`/v1/members/${theirs.member_ref}`)).statusCode).toBe(404);
  });

  test('status counts rejects and unmatched claims, and separates last attempt from last success', async () => {
    await db.pool.query(`ALTER TABLE golden_members ADD CONSTRAINT boom CHECK (first_name <> 'Boom')`);
    const page = { snapshot_date: '2026-12-22', data: [memberRow({ first_name: 'Boom' })] };
    const failed = await post('/v1/ingest', { member_pages: [page] }, 'admin2');
    await db.pool.query('ALTER TABLE golden_members DROP CONSTRAINT boom');
    expect(failed.statusCode).toBe(500);
    expect(failed.body).not.toMatch(/Boom|SYN-M/);

    const res = await get('/v1/admin/status', 'admin2');
    expect(res.json()).toMatchObject({
      members: { total: 1 },
      claims: { total: 1, unmatched: 1 },
      rejected_rows: { total: 1, by_reason: { member: { invalid_mbr_id: 1, invalid_open_gaps: 1, unknown_risk_level: 1 }, claim: {} } },
      last_attempt: { status: 'failed', error_code: 'db_23514' },
      last_success: { status: 'succeeded', members: { inserted: 1 } },
    });
    expect(res.body).not.toMatch(/SYN-M|Boom|Other/);
  });
});

test('nothing above logged a name, phone, member ID or key', () => {
  const text = logs.textWithoutIds();
  expect(text).toContain('"route":"/v1/members/:member_ref"');
  expect(text).toContain(`"tenant_id":"${TENANT2}"`);
  expect(text).not.toMatch(/SYN-M|555|Gutierrez|Boom|aaaaaaaa|bbbbbbbb/);
});
