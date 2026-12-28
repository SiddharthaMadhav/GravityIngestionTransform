import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { claimRow, golden, ID, memberRow, NOW, prefs, send, setup, snapshot } from './helpers.js';

let db: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  db = await setup(['t1', 't2']);
});
afterEach(() => db.drop());

const rows = async (sql: string) => (await db.pool.query(sql)).rows;

const OLD = '2026-06-01T12:00:00Z';
const NEW = '2026-12-01T12:00:00Z';

describe('merge', () => {
  // As strings the first timestamp sorts higher; as instants the second is newer.
  const older = memberRow({ last_contact_at: '2026-11-08T23:30:00Z', first_name: 'Older' });
  const newer = memberRow({ last_contact_at: '2026-11-08T19:00:00-06:00', first_name: 'Newer' });

  test('the same version wins whichever arrives first, and its lineage is recorded', async () => {
    await send(db.pool, { members: [older] });
    await send(db.pool, { members: [newer] });
    await send(db.pool, { members: [newer], tenant: 't2' });
    await send(db.pool, { members: [older], tenant: 't2' });

    const [a, b] = [await golden(db.pool), await golden(db.pool, ID, 't2')];
    expect(a.first_name).toBe('Newer');
    expect(b.first_name).toBe('Newer');
    expect(a.winner_content_hash).toBe(b.winner_content_hash);
    expect(a.winner_source).toBe('atlasyn-v1');
  });

  test('member_ref stays the same when the winner changes', async () => {
    await send(db.pool, { members: [older] });
    const before = await golden(db.pool);
    const result = await send(db.pool, { members: [newer] });
    const after = await golden(db.pool);
    expect(result.golden_records_changed).toBe(1);
    expect(after.first_name).toBe('Newer');
    expect(after.member_ref).toBe(before.member_ref);
  });

  test('a member missing from a later export is kept', async () => {
    await send(db.pool, { members: [memberRow()] });
    await send(db.pool, { members: [memberRow({ mbr_id: 'SYN-M-000002' })], snapshot: '2026-12-28' });
    expect(await golden(db.pool)).toBeDefined();
  });
});

describe('suppression', () => {
  const blocked = (reason: string) => ({
    contactable: false,
    contact_block_reasons: [reason],
    phone: null,
    allowed_channels: [],
  });

  test.each([true, 'true', ' YES ', 'y', '1', 1])(
    'a newer false does not clear an older opt-out written as %j',
    async (value) => {
      await send(db.pool, { members: [memberRow({ contact_prefs: prefs(value), last_contact_at: OLD })] });
      await send(db.pool, { members: [memberRow({ contact_prefs: prefs(false), last_contact_at: NEW })] });
      const g = await golden(db.pool);
      expect(g.last_contact_at.toISOString()).toContain('2026-12-01'); // the newer one did win
      expect(g).toMatchObject(blocked('do_not_contact'));
    },
  );

  test('an older record arriving late with an opt-out still applies it', async () => {
    await send(db.pool, { members: [memberRow({ last_contact_at: NEW, first_name: 'Newer' })] });
    expect((await golden(db.pool)).contactable).toBe(true);
    await send(db.pool, { members: [memberRow({ last_contact_at: OLD, contact_prefs: prefs(true) })] });
    const g = await golden(db.pool);
    expect(g.first_name).toBe('Newer');
    expect(g).toMatchObject(blocked('do_not_contact'));
  });

  test.each([true, 'Yes'])('a rejected row with a valid ID and opt-out %j still applies it', async (value) => {
    await send(db.pool, { members: [memberRow()] });
    const result = await send(db.pool, {
      members: [memberRow({ risk_level: 'Extreme', contact_prefs: prefs(value) })],
    });
    expect(result.members.rejected).toBe(1);
    expect(await golden(db.pool)).toMatchObject(blocked('do_not_contact'));
  });

  test('an opt-out in a rejected row waits for a member that arrives later', async () => {
    await send(db.pool, { members: [{ mbr_id: ID, contact_prefs: { do_not_contact: true } }] });
    expect(await golden(db.pool)).toBeUndefined();
    await send(db.pool, { members: [memberRow()] });
    expect(await golden(db.pool)).toMatchObject(blocked('do_not_contact'));
  });

  test.each(['2026-11-01', 'unknown'])('deceased_date %j is sticky', async (value) => {
    await send(db.pool, { members: [memberRow({ deceased_date: value, last_contact_at: OLD })] });
    await send(db.pool, { members: [memberRow({ last_contact_at: NEW })] });
    expect(await golden(db.pool)).toMatchObject(blocked('deceased'));
  });

  test.each(['false', 'no', 0, null, undefined])(
    'do_not_contact %j is unknown consent: blocks, warns, and is not sticky',
    async (value) => {
      const first = await send(db.pool, {
        members: [memberRow({ contact_prefs: prefs(value), last_contact_at: OLD })],
      });
      expect(first.members.rejected).toBe(0);
      expect(await golden(db.pool)).toMatchObject({
        ...blocked('consent_unknown'),
        warnings: ['do_not_contact_not_boolean'],
      });
      expect(await rows('SELECT * FROM suppressions')).toEqual([]);

      await send(db.pool, { members: [memberRow({ last_contact_at: NEW })] });
      expect(await golden(db.pool)).toMatchObject({ contactable: true, warnings: [] });
    },
  );

  test('missing contact_prefs blocks contact without rejecting the row', async () => {
    await send(db.pool, { members: [memberRow({ contact_prefs: undefined })] });
    expect(await golden(db.pool)).toMatchObject({
      contactable: false,
      contact_block_reasons: ['consent_unknown', 'no_permitted_channel'],
    });
  });

  test('a rejected row keeps its consent warning', async () => {
    await send(db.pool, { members: [memberRow({ risk_level: null, contact_prefs: prefs('true') })] });
    expect(await rows('SELECT warnings FROM rejected_rows')).toEqual([
      { warnings: ['do_not_contact_not_boolean'] },
    ]);
  });
});

describe('claims', () => {
  test('re-ingesting an old export does not reopen a closed gap', async () => {
    const old = { members: [memberRow()] };
    await send(db.pool, old);
    await send(db.pool, { claims: [claimRow()] });
    expect((await golden(db.pool)).open_gaps).toEqual(['BCS-E']);
    expect((await send(db.pool, old)).golden_records_changed).toBe(0);
    expect((await golden(db.pool)).open_gaps).toEqual(['BCS-E']);
  });

  test('a claim for an unknown member is stored, and applied when they arrive', async () => {
    const result = await send(db.pool, { claims: [claimRow()] });
    expect(result.claims.inserted).toBe(1);
    await send(db.pool, { members: [memberRow()] });
    expect((await golden(db.pool)).open_gaps).toEqual(['BCS-E']);
  });

  test('the later received_date wins in any order, and a correction reopens the gap', async () => {
    const original = claimRow();
    const correction = claimRow({ received_date: '2026-12-09', note: 'informational' });
    await send(db.pool, { members: [memberRow()], claims: [original] });
    const result = await send(db.pool, { claims: [correction] });
    expect(result.claims).toMatchObject({ inserted: 0, updated: 1 });
    expect((await golden(db.pool)).open_gaps).toEqual(['CBP', 'BCS-E']);

    const replay = await send(db.pool, { claims: [original] });
    expect(replay.claims).toMatchObject({ updated: 0, unchanged: 1 });
    expect((await golden(db.pool)).open_gaps).toEqual(['CBP', 'BCS-E']);

    await send(db.pool, { members: [memberRow()], claims: [correction, original], tenant: 't2' });
    expect((await golden(db.pool, ID, 't2')).open_gaps).toEqual(['CBP', 'BCS-E']);
  });

  test('a received_date tie is settled the same way in any order', async () => {
    const [a, b] = [claimRow(), claimRow({ note: 'informational' })];
    await send(db.pool, { claims: [a] });
    await send(db.pool, { claims: [b] });
    await send(db.pool, { claims: [b], tenant: 't2' });
    await send(db.pool, { claims: [a], tenant: 't2' });
    await send(db.pool, { claims: [a, b], tenant: 't2' });
    const stored = await rows('SELECT content_hash FROM claims');
    expect(stored).toHaveLength(2);
    expect(stored[0]).toEqual(stored[1]);
  });

  test.each([
    [{ mbr_id: 'nope' }, ['invalid_mbr_id']],
    [{ code: '' }, ['missing_code']],
    [{ note: 'closes gap' }, ['unknown_note']],
    [{ service_date: '2026-02-30' }, ['invalid_service_date']],
    [{ received_date: null }, ['invalid_received_date']],
    [{ received_date: '2026-11-30' }, ['received_before_service']],
  ])('rejects %j', async (over, reasons) => {
    const result = await send(db.pool, { claims: [claimRow(over)] });
    expect(result.claims).toMatchObject({ inserted: 0, rejected: 1 });
    expect(await rows('SELECT kind, reasons FROM rejected_rows')).toEqual([{ kind: 'claim', reasons }]);
  });
});

describe('rejected member rows', () => {
  test.each([
    [{ mbr_id: undefined }, ['invalid_mbr_id']],
    [{ mbr_id: 'SYN-M-12' }, ['invalid_mbr_id']],
    [{ last_contact_at: 'last week' }, ['last_contact_at_unparseable']],
    [{ last_contact_at: '2026-10-01T12:00:00' }, ['last_contact_at_missing_timezone']],
    [{ last_contact_at: '2026-12-29T12:00:01Z' }, ['last_contact_at_in_future']],
    [{ open_gaps: undefined }, ['invalid_open_gaps']],
    [{ risk_level: 'Extreme' }, ['unknown_risk_level']],
    [{ first_name: 'a\u0000b' }, ['unstorable_text']],
    [{ first_name: '\ud800' }, ['unstorable_text']],
    [{ risk_level: null, open_gaps: 'CBP' }, ['invalid_open_gaps', 'unknown_risk_level']],
  ])('%j is stored with its reasons and does not fail the batch', async (over, reasons) => {
    const good = memberRow({ mbr_id: 'SYN-M-000002' });
    const batch = { members: [memberRow(over), good] };
    const result = await send(db.pool, batch);
    expect(result.members).toEqual({ received: 2, inserted: 1, unchanged: 0, rejected: 1 });
    expect(await golden(db.pool, 'SYN-M-000002')).toBeDefined();

    await send(db.pool, batch); // a replay does not store it twice
    expect(await rows('SELECT reasons FROM rejected_rows')).toEqual([{ reasons }]);
  });

  test.each([null, 'text', 42, []])('a row that is %j is rejected', async (row) => {
    expect((await send(db.pool, { members: [row] })).members.rejected).toBe(1);
  });

  test('a contact up to 24 hours ahead is accepted', async () => {
    const result = await send(db.pool, { members: [memberRow({ last_contact_at: '2026-12-29T12:00:00Z' })] });
    expect(result.members.inserted).toBe(1);
  });

  test('a bad phone is not a reason to reject', async () => {
    const result = await send(db.pool, { members: [memberRow({ phone: 5550100 })] });
    expect(result.members.rejected).toBe(0);
    expect(await golden(db.pool)).toMatchObject({ contactable: true, phone: null, phone_status: 'invalid' });
  });
});

test('the same row twice in one batch is stored once', async () => {
  const result = await send(db.pool, { members: [memberRow(), memberRow()], claims: [claimRow(), claimRow()] });
  expect(result.members).toMatchObject({ received: 2, inserted: 1, unchanged: 1 });
  expect(result.claims).toMatchObject({ received: 2, inserted: 1, unchanged: 1 });
});

test('parallel ingests of the same data end up the same as one', async () => {
  const batch = { members: [memberRow()], claims: [claimRow()] };
  const results = await Promise.all([send(db.pool, batch), send(db.pool, batch), send(db.pool, batch)]);
  expect(results.map((r) => r.members.inserted).sort()).toEqual([0, 0, 1]);
  expect(await rows('SELECT mbr_id FROM golden_members')).toEqual([{ mbr_id: ID }]);
});

test('the same mbr_id in two tenants stays separate', async () => {
  await send(db.pool, { members: [memberRow({ contact_prefs: prefs(true) })], claims: [claimRow()] });
  await send(db.pool, { members: [memberRow()], tenant: 't2' });
  const [a, b] = [await golden(db.pool), await golden(db.pool, ID, 't2')];
  expect(a).toMatchObject({ contactable: false, open_gaps: ['BCS-E'] });
  expect(b).toMatchObject({ contactable: true, open_gaps: ['CBP', 'BCS-E'] });
  expect(a.member_ref).not.toBe(b.member_ref);
});

describe('run history', () => {
  const runs = () => rows('SELECT status, error_code, finished_at, members_inserted FROM ingest_runs ORDER BY started_at');

  test('a forced failure leaves the data unchanged and is recorded as failed', async () => {
    await send(db.pool, { members: [memberRow()], claims: [claimRow()] });
    const before = await snapshot(db.pool);

    // Fails on the last write, after versions, suppressions and claims were stored.
    await db.pool.query(`ALTER TABLE golden_members ADD CONSTRAINT boom CHECK (first_name <> 'Secretname')`);
    const bad = {
      members: [memberRow({ first_name: 'Secretname', last_contact_at: NEW, contact_prefs: prefs(true) }), 'junk'],
      claims: [claimRow({ code: 'BCS-E' })],
      now: new Date(NOW.getTime() + 1000),
    };
    await expect(send(db.pool, bad)).rejects.toThrow();

    expect(await snapshot(db.pool)).toEqual(before);
    const history = await runs();
    expect(history).toMatchObject([
      { status: 'succeeded', error_code: null, members_inserted: 1 },
      { status: 'failed', error_code: 'db_23514', members_inserted: 0 },
    ]);
    expect(history[1].finished_at).not.toBeNull();
    expect(JSON.stringify(await rows('SELECT * FROM ingest_runs'))).not.toMatch(/Secretname|SYN-M/);

    await db.pool.query('ALTER TABLE golden_members DROP CONSTRAINT boom');
    expect((await send(db.pool, bad)).members.inserted).toBe(1); // a retry works
  });

  test('a run left "running" by a crash does not block later ingests', async () => {
    await db.pool.query(
      `INSERT INTO ingest_runs (tenant_id, run_id, trigger, started_at, status)
       VALUES ('t1', gen_random_uuid(), 'test', '2026-12-01', 'running')`,
    );
    expect((await send(db.pool, { members: [memberRow()] })).members.inserted).toBe(1);
    expect((await runs()).map((r) => r.status)).toEqual(['running', 'succeeded']);
  });
});

test('a claim from last year does not close a gap in this year', async () => {
  await send(db.pool, { members: [memberRow()], claims: [claimRow()], snapshot: '2027-01-04', now: NOW });
  expect((await golden(db.pool)).open_gaps).toEqual(['CBP', 'BCS-E']);
});
