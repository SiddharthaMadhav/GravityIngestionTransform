// Ingests the supplied files into a real Postgres and checks the results that were
// calculated before the build. If one fails, investigate; do not edit the numbers.
import { afterAll, beforeAll, expect, test } from 'vitest';
import { bootstrap, HARBORVIEW, TENANT2 } from '../../src/bootstrap.js';
import { rankWorklist } from '../../src/domain/priority.js';
import { ingest, rebuildGolden } from '../../src/ingest/ingest.js';
import { loadBundled } from '../../src/ingest/payload.js';
import { createLogger } from '../../src/logger.js';
import { captureLogs } from '../helpers.js';
import { NOW, setup, snapshot } from './helpers.js';

const logs = captureLogs();
let db: Awaited<ReturnType<typeof setup>>;
let members: any[];

beforeAll(async () => {
  db = await setup([]);
  await bootstrap(db.pool, createLogger(logs.stream), { seed: true, now: () => NOW, keys: [] });
  members = (await db.pool.query('SELECT * FROM golden_members WHERE tenant_id = $1', [HARBORVIEW])).rows;
});
afterAll(() => db.drop());

const count = async (table: string, tenant = HARBORVIEW) =>
  (await db.pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [tenant])).rows[0].n;

test('112 members, 8 claims, no rejected rows', async () => {
  expect(members).toHaveLength(112);
  expect(await count('claims')).toBe(8);
  expect(await count('rejected_rows')).toBe(0);
});

test('8 members are not contactable', async () => {
  expect(members.filter((m) => !m.contactable)).toHaveLength(8);
  expect(await count('suppressions')).toBe(8);
});

test('effective open gaps: CBP 96, BCS-E 25', () => {
  const open = members.flatMap((m) => m.open_gaps);
  expect(open.filter((g) => g === 'CBP')).toHaveLength(96);
  expect(open.filter((g) => g === 'BCS-E')).toHaveLength(25);
});

test('members changed by a closing claim', () => {
  const gapsOf = (id: string) => members.find((m) => m.mbr_id === id)?.open_gaps;
  expect(gapsOf('SYN-M-545511')).toEqual([]);
  expect(gapsOf('SYN-M-762443')).toEqual([]);
  expect(gapsOf('SYN-M-603099')).toEqual([]);
  expect(gapsOf('SYN-M-055671')).toEqual(['BCS-E']);
});

test('the five unusable phones and the two contacts dated after the snapshot', () => {
  const ids = (rows: any[]) => rows.map((m) => m.mbr_id).sort();
  expect(ids(members.filter((m) => m.phone_status === 'invalid'))).toEqual([
    'SYN-M-461669',
    'SYN-M-539863',
    'SYN-M-782887',
    'SYN-M-785221',
    'SYN-M-841450',
  ]);
  expect(ids(members.filter((m) => m.warnings.length > 0))).toEqual(['SYN-M-751865', 'SYN-M-756003']);
});

test.each([
  ['alvarez-r', 17, ['SYN-M-864289', 'SYN-M-160053', 'SYN-M-044604']],
  ['brooks-t', 20, ['SYN-M-381712', 'SYN-M-225340', 'SYN-M-028424']],
  ['engstrom-k', 16, ['SYN-M-177150', 'SYN-M-422610', 'SYN-M-656460']],
  ['gomez-l', 18, ['SYN-M-989005', 'SYN-M-216327', 'SYN-M-091947']],
  ['huang-j', 14, ['SYN-M-116515', 'SYN-M-373635', 'SYN-M-342879']],
  ['jackson-d', 16, ['SYN-M-542664', 'SYN-M-134449', 'SYN-M-996545']],
])('priority list for %s', (id, size, firstThree) => {
  const candidates = members.map((m) => ({
    mbrId: m.mbr_id,
    careManagerId: m.care_manager_id,
    contactable: m.contactable,
    openGaps: m.open_gaps,
    riskLevel: m.risk_level,
    lastContactAt: m.last_contact_at,
  }));
  const ranked = rankWorklist(candidates, id);
  expect(ranked).toHaveLength(size);
  expect(ranked.slice(0, 3).map((m) => m.mbrId)).toEqual(firstThree);
});

test('ingesting the files again changes nothing except the run history', async () => {
  const before = await snapshot(db.pool);
  const result = await ingest(HARBORVIEW, db.pool, await loadBundled(), { trigger: 'test', now: () => NOW });
  expect(result).toMatchObject({
    members: { received: 112, inserted: 0, unchanged: 112, rejected: 0 },
    claims: { received: 8, inserted: 0, updated: 0, unchanged: 8, rejected: 0 },
    golden_records_changed: 0,
  });
  expect(await snapshot(db.pool)).toEqual(before);
  expect(await count('ingest_runs')).toBe(2);
});

test('emptying and rebuilding golden_members gives identical records and member_refs', async () => {
  const read = async () =>
    (
      await db.pool.query(
        `SELECT to_jsonb(g) - 'updated_at' AS record, r.member_ref
         FROM golden_members g JOIN member_refs r USING (tenant_id, mbr_id) ORDER BY mbr_id`,
      )
    ).rows;
  const before = await read();
  await db.pool.query('DELETE FROM golden_members');
  expect(await rebuildGolden(HARBORVIEW, db.pool)).toBe(112);
  expect(await read()).toEqual(before);
  expect(before).toHaveLength(112);
});

test('the second tenant exists and is empty', async () => {
  expect(await count('tenants', TENANT2)).toBe(1);
  expect(await count('golden_members', TENANT2)).toBe(0);
});

test('the ingest log has counts but no member data', () => {
  expect(logs.text()).toContain('"received":112');
  expect(logs.textWithoutIds()).not.toMatch(/SYN-M|555|Gutierrez|Darnell/);
});
