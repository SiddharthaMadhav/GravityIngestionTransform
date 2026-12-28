import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { bootstrap, HARBORVIEW } from '../../src/bootstrap.js';
import { ingest } from '../../src/ingest/ingest.js';
import { loadBundled, payloadSchema } from '../../src/ingest/payload.js';
import { buildApp } from '../../src/http/app.js';
import { createLogger } from '../../src/logger.js';
import { captureLogs } from '../helpers.js';
import { claimRow, golden, ID, memberRow, NOW, prefs, send, setup, snapshot } from './helpers.js';

let db: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  db = await setup(['t1', 't2']);
});
afterEach(() => db.drop());

const rows = async (sql: string) => (await db.pool.query(sql)).rows;

/** A valid v2 row for the same member as memberRow(). */
function v2Row(over: Record<string, unknown> = {}) {
  return {
    member_id: ID,
    given_name: 'Test',
    family_name: 'Member',
    language: 'Spanish',
    phone_e164: '+16155550142',
    assigned_cm: 'Brooks T.',
    risk_tier: 4,
    care_gaps: ['BCS-E'],
    last_contact: { at: '2026-11-02T14:10:00-06:00', outcome: 'reached' },
    consent: { outreach_status: 'opted_in' },
    date_of_death: null,
    source_updated_at: '2026-12-22T00:00:00Z', // the day after the v1 snapshot
    ...over,
  };
}
const consent = (outreach_status: unknown) => ({ outreach_status });

function sendV2(members: unknown[], { exported = '2026-12-27T09:00:00Z', tenant = 't1' } = {}) {
  const payload = payloadSchema.parse({
    member_pages: [{ schema_version: '2', exported_at: exported, members }],
  });
  return ingest(tenant, db.pool, payload, { trigger: 'test', now: () => NOW });
}
const sendV1 = (over: Record<string, unknown> = {}, tenant = 't1') =>
  send(db.pool, { members: [memberRow(over)], tenant });

/** The golden record without the fields that differ between any two tenants. */
async function comparable(tenant: string) {
  const { tenant_id, member_ref, updated_at, ...record } = await golden(db.pool, ID, tenant);
  return record;
}

test('a v2 row maps to the same internal record as v1', async () => {
  await sendV2([v2Row()]);
  expect(await golden(db.pool)).toMatchObject({
    first_name: 'Test',
    last_name: 'Member',
    preferred_language: 'es',
    phone: '+16155550142',
    care_manager_id: 'brooks-t',
    risk_level: 'Very High',
    open_gaps: ['BCS-E'],
    last_contact_outcome: 'reached',
    winner_source: 'atlasyn-v2',
    warnings: [],
  });
  expect(
    await rows(`SELECT schema_version, snapshot_date::text, source_updated_at, exported_at FROM member_versions`),
  ).toEqual([
    {
      schema_version: '2',
      snapshot_date: '2026-12-27',
      source_updated_at: new Date('2026-12-22T00:00:00Z'),
      exported_at: new Date('2026-12-27T09:00:00Z'),
    },
  ]);
});

test('snapshot_date is the UTC date of exported_at', async () => {
  await sendV2([v2Row()], { exported: '2026-12-27T22:00:00-05:00' });
  expect(await rows('SELECT snapshot_date::text FROM member_versions')).toEqual([{ snapshot_date: '2026-12-28' }]);
});

test.each([[4, 'Very High'], [3, 'High'], [2, 'Moderate'], [1, 'Low']])('risk_tier %i is %s', async (tier, level) => {
  await sendV2([v2Row({ risk_tier: tier })]);
  expect((await golden(db.pool)).risk_level).toBe(level);
});

test.each([
  ['English', 'en', []],
  ['Spanish', 'es', []],
  ['Haitian Creole', 'ht', []],
  ['Klingon', null, ['unknown_language']],
  [null, null, ['unknown_language']],
])('language %j is %j', async (language, code, warnings) => {
  await sendV2([v2Row({ language })]);
  expect(await golden(db.pool)).toMatchObject({ preferred_language: code, warnings });
});

test('a number from another country is not turned into a US number', async () => {
  await sendV2([v2Row({ phone_e164: '+4932123456' })]);
  expect(await golden(db.pool)).toMatchObject({ phone: null, phone_status: 'invalid' });
});

describe('rejected v2 rows', () => {
  test.each([
    [{ source_updated_at: undefined }, ['source_updated_at_missing']],
    [{ source_updated_at: null }, ['source_updated_at_missing']],
    [{ source_updated_at: 'recently' }, ['source_updated_at_unparseable']],
    [{ source_updated_at: '2026-12-22T00:00:00' }, ['source_updated_at_missing_timezone']],
    [{ source_updated_at: '2026-12-29T12:00:01Z' }, ['source_updated_at_in_future']],
    [{ last_contact: { at: 'x' } }, ['last_contact_at_unparseable']],
    [{ risk_tier: 5 }, ['unknown_risk_level']],
    [{ risk_tier: '4' }, ['unknown_risk_level']],
    [{ care_gaps: null }, ['invalid_open_gaps']],
    [{ member_id: '1' }, ['invalid_mbr_id']],
  ])('%j', async (over, reasons) => {
    const result = await sendV2([v2Row(over), v2Row({ member_id: 'SYN-M-000002' })]);
    expect(result.members).toEqual({ received: 2, inserted: 1, unchanged: 0, rejected: 1 });
    expect(await rows('SELECT source, reasons FROM rejected_rows')).toEqual([{ source: 'atlasyn-v2', reasons }]);
  });

  test('exactly 24 hours ahead is accepted', async () => {
    expect((await sendV2([v2Row({ source_updated_at: '2026-12-29T12:00:00Z' })])).members.inserted).toBe(1);
  });
});

describe('merge between schemas', () => {
  test('either arrival order gives the same record', async () => {
    const claims = [claimRow({ code: 'BCS-E' })];
    await sendV1({ contact_prefs: prefs(true) });
    await sendV2([v2Row({ last_contact: null })]);
    await send(db.pool, { claims });

    await send(db.pool, { claims, tenant: 't2' });
    await sendV2([v2Row({ last_contact: null })], { tenant: 't2' });
    await sendV1({ contact_prefs: prefs(true) }, 't2');

    expect(await comparable('t2')).toEqual(await comparable('t1'));
    expect(await rows('SELECT count(*)::int AS n FROM golden_members')).toEqual([{ n: 2 }]); // one per tenant
  });

  test('v2 changed on the v1 snapshot day is stale, however new its last contact is', async () => {
    await sendV1();
    await sendV2([
      v2Row({
        source_updated_at: '2026-12-21T23:59:59Z',
        last_contact: { at: '2026-12-27T08:00:00Z', outcome: 'reached' },
      }),
    ]);
    expect(await golden(db.pool)).toMatchObject({ winner_source: 'atlasyn-v1', open_gaps: ['CBP', 'BCS-E'] });
  });

  test('v2 changed later wins even when its last contact is older', async () => {
    await sendV1();
    await sendV2([v2Row({ last_contact: { at: '2020-01-01T00:00:00Z', outcome: 'reached' } })]);
    expect((await golden(db.pool)).winner_source).toBe('atlasyn-v2');
  });

  test('the comparison uses the UTC date, not the local one', async () => {
    await sendV1();
    await sendV2([v2Row({ source_updated_at: '2026-12-21T20:00:00-05:00' })]); // 01:00Z on the 22nd
    expect((await golden(db.pool)).winner_source).toBe('atlasyn-v2');
  });

  test('it is compared with the latest v1 snapshot, even if that v1 version lost', async () => {
    await send(db.pool, { members: [memberRow()] });
    await send(db.pool, { members: [memberRow({ last_contact_at: null })], snapshot: '2026-12-24' });
    await sendV2([v2Row({ source_updated_at: '2026-12-23T00:00:00Z' })]);
    expect(await golden(db.pool)).toMatchObject({
      winner_source: 'atlasyn-v1',
      winner_snapshot_date: expect.any(Date),
      last_contact_outcome: 'voicemail',
    });
    await sendV2([v2Row({ source_updated_at: '2026-12-25T00:00:00Z' })]);
    expect((await golden(db.pool)).winner_source).toBe('atlasyn-v2');
  });

  test('v2 against v2: the newest source_updated_at wins, not the newest contact or export', async () => {
    const newer = v2Row({ source_updated_at: '2026-12-26T00:00:00Z', risk_tier: 1, last_contact: null });
    await sendV2([newer], { exported: '2026-12-26T09:00:00Z' });
    await sendV2([v2Row()], { exported: '2026-12-27T09:00:00Z' });
    expect((await golden(db.pool)).risk_level).toBe('Low');
  });

  test('v2 tie: the later exported_at wins on the same day, in any order', async () => {
    const [a, b] = [v2Row({ risk_tier: 1 }), v2Row({ risk_tier: 2 })];
    const [nine, noon, five] = ['09', '12', '17'].map((h) => ({ exported: `2026-12-27T${h}:00:00Z` }));
    await sendV2([a], nine);
    await sendV2([b], noon);
    expect((await golden(db.pool)).risk_level).toBe('Moderate');
    // The unchanged row a is exported again: it is now the later one.
    expect((await sendV2([a], five)).members).toMatchObject({ inserted: 0, unchanged: 1 });
    expect((await golden(db.pool)).risk_level).toBe('Low');

    for (const [row, when] of [[a, five], [b, noon], [a, nine]] as const) await sendV2([row], { ...when, tenant: 't2' });
    expect(await comparable('t2')).toEqual(await comparable('t1'));
  });
});

describe('consent', () => {
  const blocked = (...reasons: string[]) => ({
    contactable: false,
    contact_block_reasons: reasons,
    phone: null,
    allowed_channels: [],
  });

  test('a stale v2 opted_out still blocks', async () => {
    await sendV1();
    await sendV2([v2Row({ source_updated_at: '2026-12-01T00:00:00Z', consent: consent('opted_out') })]);
    expect(await golden(db.pool)).toMatchObject({ winner_source: 'atlasyn-v1', ...blocked('do_not_contact') });
  });

  test('a rejected v2 opted_out or death still blocks', async () => {
    await sendV1();
    await sendV2([v2Row({ risk_tier: 9, consent: consent('opted_out'), date_of_death: '2026-12-20' })]);
    expect(await golden(db.pool)).toMatchObject(blocked('do_not_contact', 'deceased'));
  });

  test('v2 opted_in does not clear a v1 opt-out', async () => {
    await sendV1({ contact_prefs: prefs(true) });
    await sendV2([v2Row()]);
    expect(await golden(db.pool)).toMatchObject({ winner_source: 'atlasyn-v2', ...blocked('do_not_contact') });
  });

  test('v2 opted_in does not clear an earlier v2 opted_out or death', async () => {
    await sendV2([v2Row({ consent: consent('opted_out'), date_of_death: '2026-12-20' })]);
    await sendV2([v2Row({ source_updated_at: '2026-12-26T00:00:00Z' })]);
    expect(await golden(db.pool)).toMatchObject(blocked('do_not_contact', 'deceased'));
  });

  test.each(['OPTED_OUT', ' opted_out ', 'Opted Out', 'opted-out', 'OPTED - OUT'])(
    'opt-out written as %j is sticky, with a warning',
    async (status) => {
      await sendV1();
      await sendV2([v2Row({ consent: consent(status) })]);
      expect(await golden(db.pool)).toMatchObject({
        ...blocked('do_not_contact'),
        warnings: ['outreach_status_not_exact'],
      });
      await sendV2([v2Row({ source_updated_at: '2026-12-26T00:00:00Z' })]); // a newer opted_in
      expect(await golden(db.pool)).toMatchObject({ ...blocked('do_not_contact'), warnings: [] });
    },
  );

  test('an inexact opt-out also counts in a stale or rejected row', async () => {
    await sendV1();
    await sendV2([v2Row({ source_updated_at: '2026-12-01T00:00:00Z', consent: consent('Opted Out') })]);
    expect(await golden(db.pool)).toMatchObject({ winner_source: 'atlasyn-v1', ...blocked('do_not_contact') });
    await sendV1({}, 't2');
    await sendV2([v2Row({ risk_tier: 9, consent: consent('opted-out') })], { tenant: 't2' });
    expect(await golden(db.pool, ID, 't2')).toMatchObject(blocked('do_not_contact'));
  });

  test('an exact opted_out has no warning', async () => {
    await sendV2([v2Row({ consent: consent('opted_out') })]);
    expect(await golden(db.pool)).toMatchObject({ ...blocked('do_not_contact', 'no_permitted_channel'), warnings: [] });
  });

  test.each(['OPTED_IN', 'opted in', ' opted_in', 'optedout', 'not opted out', '', null, undefined, true])('status %j is unknown consent and not sticky', async (status) => {
    await sendV1();
    await sendV2([v2Row({ consent: consent(status) })]);
    expect(await golden(db.pool)).toMatchObject({
      ...blocked('consent_unknown'),
      warnings: ['outreach_status_unknown'],
    });
    expect(await rows('SELECT * FROM suppressions')).toEqual([]);
    await sendV2([v2Row({ source_updated_at: '2026-12-26T00:00:00Z' })]);
    expect((await golden(db.pool)).contactable).toBe(true);
  });
});

describe('where v2 is silent', () => {
  test('sex, birth year, channels and last contact come from v1', async () => {
    await sendV1({ contact_prefs: { phone: false, sms: true, do_not_contact: false }, last_contact_outcome: 'wrong_number' });
    await sendV2([v2Row({ last_contact: null })]);
    expect(await golden(db.pool)).toMatchObject({
      winner_source: 'atlasyn-v2',
      sex: 'F',
      birth_year: 1960,
      allowed_channels: ['sms'],
      last_contact_at: new Date('2026-10-01T12:00:00Z'),
      last_contact_outcome: 'wrong_number',
      phone: '+16155550142',
    });
  });

  test('they come from the winning v1 version when there are several', async () => {
    await send(db.pool, { members: [memberRow({ last_contact_at: '2026-12-20T00:00:00Z', sex: 'M', last_contact_outcome: 'reached' })], snapshot: '2026-12-20' });
    await sendV1();
    await sendV2([v2Row({ last_contact: null })]);
    expect(await golden(db.pool)).toMatchObject({ sex: 'M', last_contact_outcome: 'reached' });
  });

  test('a last contact that v2 does give is kept whole', async () => {
    await sendV1();
    await sendV2([v2Row({ last_contact: { at: '2026-11-02T14:10:00-06:00', outcome: null } })]);
    expect(await golden(db.pool)).toMatchObject({
      last_contact_at: new Date('2026-11-02T20:10:00Z'),
      last_contact_outcome: null,
    });
  });

  test('with no v1 version, opted_in allows phone but not SMS', async () => {
    await sendV2([v2Row({ last_contact: null })]);
    expect(await golden(db.pool)).toMatchObject({
      sex: null,
      birth_year: null,
      last_contact_at: null,
      last_contact_outcome: null,
      contactable: true,
      allowed_channels: ['phone'],
    });
  });
});

test('a different name is a warning, whichever version wins; case and spacing are not', async () => {
  await sendV1();
  await sendV2([v2Row({ given_name: ' TEST ' })]);
  expect((await golden(db.pool)).warnings).toEqual([]);
  await sendV1({}, 't2');
  await sendV2([v2Row({ family_name: 'Other', source_updated_at: '2026-12-01T00:00:00Z' })], { tenant: 't2' });
  expect(await golden(db.pool, ID, 't2')).toMatchObject({ last_name: 'Member', warnings: ['name_mismatch'] });
});

test('a row repeated in one file is stored once, and replay changes nothing', async () => {
  const members = [v2Row(), v2Row()];
  expect((await sendV2(members)).members).toEqual({ received: 2, inserted: 1, unchanged: 1, rejected: 0 });
  const before = await snapshot(db.pool);
  expect(await sendV2(members)).toMatchObject({
    members: { inserted: 0, unchanged: 2 },
    golden_records_changed: 0,
  });
  expect(await snapshot(db.pool)).toEqual(before);
});

test('an unknown schema version or a bad exported_at refuses the payload', () => {
  const page = { schema_version: '2', exported_at: '2026-12-27T09:00:00Z', members: [] };
  const ok = (over: object) => payloadSchema.safeParse({ member_pages: [{ ...page, ...over }] }).success;
  expect(ok({})).toBe(true);
  expect(ok({ schema_version: '3' })).toBe(false);
  expect(ok({ schema_version: 2 })).toBe(false);
  expect(ok({ exported_at: '2026-12-27T09:00:00' })).toBe(false);
});

describe('INGEST_V1_ENABLED=false', () => {
  const ADMIN = 'b'.repeat(40);
  const keys = [{ tenantId: HARBORVIEW, role: 'admin' as const, key: ADMIN }];
  const logger = () => createLogger(captureLogs().stream);

  test('stored v1 data stays in use, and only new v1 pages are refused', async () => {
    await bootstrap(db.pool, logger(), { seed: true, now: () => NOW, keys });
    const before = await snapshot(db.pool);

    // A restart with v1 switched off re-ingests only v2 and the claims.
    await bootstrap(db.pool, logger(), { seed: true, v1Enabled: false, now: () => NOW, keys });
    expect(await snapshot(db.pool)).toEqual(before);

    const app = buildApp({ pool: db.pool, logger: logger(), now: () => NOW, v1Enabled: false });
    const post = (member_pages: unknown[]) =>
      app.inject({ method: 'POST', url: '/v1/ingest', headers: { authorization: `Bearer ${ADMIN}` }, payload: { member_pages } });
    const refused = await post([{ snapshot_date: '2026-12-28', data: [memberRow()] }]);
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.code).toBe('v1_disabled');
    expect(await snapshot(db.pool)).toEqual(before);

    const accepted = await post([{ schema_version: '2', exported_at: '2026-12-27T09:00:00Z', members: [v2Row()] }]);
    expect(accepted.json().members.inserted).toBe(1);
    await app.close();
  });
});

test('the v1 files alone still give the results from before v2', async () => {
  const all = await loadBundled();
  const v1Only = { ...all, member_pages: all.member_pages.filter((p) => p.schema_version !== '2') };
  await ingest('t1', db.pool, v1Only, { trigger: 'test', now: () => NOW });
  const lists = await rows(
    `SELECT care_manager_id AS id, count(*)::int AS n FROM golden_members
     WHERE contactable AND open_gap_count > 0 GROUP BY 1 ORDER BY 1`,
  );
  expect(lists.map((l) => [l.id, l.n])).toEqual([
    ['alvarez-r', 17],
    ['brooks-t', 20],
    ['engstrom-k', 16],
    ['gomez-l', 18],
    ['huang-j', 14],
    ['jackson-d', 16],
  ]);
  const [totals] = await rows(
    `SELECT count(*)::int AS members, count(*) FILTER (WHERE NOT contactable)::int AS blocked,
            count(*) FILTER (WHERE 'CBP' = ANY(open_gaps))::int AS cbp,
            count(*) FILTER (WHERE 'BCS-E' = ANY(open_gaps))::int AS bcs FROM golden_members`,
  );
  expect(totals).toEqual({ members: 112, blocked: 8, cbp: 96, bcs: 25 });
});
