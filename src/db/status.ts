import type pg from 'pg';

type Counts = Record<string, number>;

export interface RunSummary {
  run_id: string;
  status: 'running' | 'succeeded' | 'failed';
  error_code: string | null;
  trigger: string;
  started_at: Date;
  finished_at: Date | null;
  members: { received: number; inserted: number; unchanged: number; rejected: number };
  claims: { received: number; inserted: number; updated: number; unchanged: number; rejected: number };
  golden_records_changed: number;
}

export interface Status {
  members: { total: number; contactable: number; not_contactable: number; blocked_by_reason: Counts };
  open_gaps: Counts;
  claims: { total: number; unmatched: number };
  rejected_rows: { total: number; by_reason: { member: Counts; claim: Counts } };
  data_warnings: Counts;
  last_attempt: RunSummary | null;
  last_success: RunSummary | null;
}

/** Counts and reason codes only: nothing here identifies a member. */
export async function getStatus(tenantId: string, pool: pg.Pool): Promise<Status> {
  const count = async (sql: string): Promise<Counts> => {
    const { rows } = await pool.query<{ k: string; n: number }>(sql, [tenantId]);
    return Object.fromEntries(rows.map((r) => [r.k, r.n]));
  };
  const tally = (table: string, column: string, extra = '') =>
    count(
      `SELECT code AS k, count(*)::int AS n FROM ${table}, unnest(${column}) AS code
       WHERE tenant_id = $1 ${extra} GROUP BY code ORDER BY code`,
    );
  const lastRun = async (extra = ''): Promise<RunSummary | null> => {
    const { rows } = await pool.query<RunSummary>(
      `SELECT run_id, status, error_code, trigger, started_at, finished_at,
         json_build_object('received', members_received, 'inserted', members_inserted,
           'unchanged', members_unchanged, 'rejected', members_rejected) AS members,
         json_build_object('received', claims_received, 'inserted', claims_inserted,
           'updated', claims_updated, 'unchanged', claims_unchanged, 'rejected', claims_rejected) AS claims,
         golden_changed AS golden_records_changed
       FROM ingest_runs WHERE tenant_id = $1 ${extra} ORDER BY started_at DESC LIMIT 1`,
      [tenantId],
    );
    return rows[0] ?? null;
  };

  const totals = await count(`
    SELECT 'members' AS k, count(*)::int AS n FROM golden_members WHERE tenant_id = $1
    UNION ALL SELECT 'contactable', count(*)::int FROM golden_members WHERE tenant_id = $1 AND contactable
    UNION ALL SELECT 'claims', count(*)::int FROM claims WHERE tenant_id = $1
    UNION ALL SELECT 'unmatched', count(*)::int FROM claims c WHERE tenant_id = $1 AND NOT EXISTS (
      SELECT 1 FROM golden_members g WHERE g.tenant_id = c.tenant_id AND g.mbr_id = c.mbr_id)
    UNION ALL SELECT 'rejected', count(*)::int FROM rejected_rows WHERE tenant_id = $1`);
  const total = (key: string) => totals[key] ?? 0;

  return {
    members: {
      total: total('members'),
      contactable: total('contactable'),
      not_contactable: total('members') - total('contactable'),
      blocked_by_reason: await tally('golden_members', 'contact_block_reasons'),
    },
    open_gaps: await tally('golden_members', 'open_gaps'),
    claims: { total: total('claims'), unmatched: total('unmatched') },
    rejected_rows: {
      total: total('rejected'),
      by_reason: {
        member: await tally('rejected_rows', 'reasons', `AND kind = 'member'`),
        claim: await tally('rejected_rows', 'reasons', `AND kind = 'claim'`),
      },
    },
    data_warnings: await tally('golden_members', 'warnings'),
    last_attempt: await lastRun(),
    last_success: await lastRun(`AND status = 'succeeded'`),
  };
}
