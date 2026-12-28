import type pg from 'pg';
import type { Claim, Suppression } from '../domain/types.js';
import type { IngestResult } from '../ingest/ingest.js';

// Batches are sent as one JSON parameter and unpacked by jsonb_to_recordset, so
// each function is a single statement however many rows there are.

export interface VersionRow {
  source: string;
  schema_version: '1' | '2';
  mbr_id: string;
  snapshot_date: string;
  content_hash: string;
  last_contact_at: Date | null;
  source_updated_at: Date | null;
  exported_at: Date | null;
  warnings: string[];
  raw: unknown;
}

export interface SuppressionRow {
  mbr_id: string;
  kind: 'do_not_contact' | 'deceased';
  content_hash: string;
}

export interface ClaimRow {
  mbr_id: string;
  code: string;
  service_date: string;
  received_date: string;
  note: string;
  content_hash: string;
  raw: unknown;
}

export interface RejectedRow {
  source: string;
  kind: 'member' | 'claim';
  content_hash: string;
  reasons: string[];
  warnings: string[];
  raw: string;
}

export interface StoredVersion {
  source: string;
  schema_version: '1' | '2';
  exported_at: Date | null;
  mbr_id: string;
  snapshot_date: string;
  content_hash: string;
  warnings: string[];
  raw: unknown;
}

const INGEST_LOCK = 727_002;

/** One ingest at a time per tenant. Released when the transaction ends. */
export async function lockTenant(tenantId: string, client: pg.PoolClient): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [INGEST_LOCK, tenantId]);
}

/**
 * Returns how many versions were new. When v2 sends an unchanged row again on the same
 * day, only exported_at moves, to the latest, so that arrival order cannot matter.
 */
export async function insertVersions(
  tenantId: string,
  client: pg.PoolClient,
  runId: string,
  rows: readonly VersionRow[],
): Promise<number> {
  const res = await client.query<{ inserted: boolean }>(
    `INSERT INTO member_versions AS v
       (tenant_id, source, schema_version, mbr_id, snapshot_date, content_hash, last_contact_at,
        source_updated_at, exported_at, warnings, raw, first_run_id)
     SELECT $1, r.source, r.schema_version, r.mbr_id, r.snapshot_date, r.content_hash, r.last_contact_at,
            r.source_updated_at, r.exported_at, r.warnings, r.raw, $2
     FROM jsonb_to_recordset($3::jsonb) AS r(
       source text, schema_version text, mbr_id text, snapshot_date date, content_hash text,
       last_contact_at timestamptz, source_updated_at timestamptz, exported_at timestamptz,
       warnings text[], raw jsonb)
     ON CONFLICT (tenant_id, source, mbr_id, snapshot_date, content_hash)
       DO UPDATE SET exported_at = excluded.exported_at
       WHERE excluded.exported_at > v.exported_at -- never true for v1, which has none
     RETURNING (xmax = 0) AS inserted`,
    [tenantId, runId, JSON.stringify(rows)],
  );
  return res.rows.filter((r) => r.inserted).length;
}

/** Insert only: an existing suppression is never changed or removed. */
export async function insertSuppressions(
  tenantId: string,
  client: pg.PoolClient,
  runId: string,
  rows: readonly SuppressionRow[],
): Promise<void> {
  await client.query(
    `INSERT INTO suppressions (tenant_id, mbr_id, kind, content_hash, first_run_id)
     SELECT $1, r.mbr_id, r.kind, r.content_hash, $2
     FROM jsonb_to_recordset($3::jsonb) AS r(mbr_id text, kind text, content_hash text)
     ON CONFLICT DO NOTHING`,
    [tenantId, runId, JSON.stringify(rows)],
  );
}

/** Keeps the later received_date, then the higher hash. Same rule as compareClaims. */
export async function upsertClaims(
  tenantId: string,
  client: pg.PoolClient,
  runId: string,
  rows: readonly ClaimRow[],
): Promise<{ inserted: number; updated: number }> {
  const res = await client.query<{ inserted: boolean }>(
    `INSERT INTO claims AS c
       (tenant_id, mbr_id, code, service_date, received_date, note, content_hash, raw, last_run_id)
     SELECT $1, r.mbr_id, r.code, r.service_date, r.received_date, r.note, r.content_hash, r.raw, $2
     FROM jsonb_to_recordset($3::jsonb) AS r(
       mbr_id text, code text, service_date date, received_date date, note text, content_hash text, raw jsonb)
     ON CONFLICT (tenant_id, mbr_id, code, service_date) DO UPDATE SET
       received_date = excluded.received_date,
       note          = excluded.note,
       content_hash  = excluded.content_hash,
       raw           = excluded.raw,
       last_run_id   = excluded.last_run_id
     WHERE (excluded.received_date, excluded.content_hash) > (c.received_date, c.content_hash)
     RETURNING (xmax = 0) AS inserted -- xmax is 0 only for a freshly inserted row`,
    [tenantId, runId, JSON.stringify(rows)],
  );
  const inserted = res.rows.filter((r) => r.inserted).length;
  return { inserted, updated: res.rows.length - inserted };
}

export async function insertRejected(
  tenantId: string,
  client: pg.PoolClient,
  runId: string,
  rows: readonly RejectedRow[],
): Promise<void> {
  await client.query(
    `INSERT INTO rejected_rows (tenant_id, source, kind, content_hash, reasons, warnings, raw, first_run_id)
     SELECT $1, r.source, r.kind, r.content_hash, r.reasons, r.warnings, r.raw, $2
     FROM jsonb_to_recordset($3::jsonb) AS r(
       source text, kind text, content_hash text, reasons text[], warnings text[], raw text)
     ON CONFLICT DO NOTHING`,
    [tenantId, runId, JSON.stringify(rows)],
  );
}

// The three run functions take the pool, not the ingest's own connection, because
// they must be kept when the data transaction rolls back.

export async function startRun(
  tenantId: string,
  pool: pg.Pool,
  run: { runId: string; trigger: string; startedAt: Date },
): Promise<void> {
  await pool.query(
    `INSERT INTO ingest_runs (tenant_id, run_id, trigger, started_at, status)
     VALUES ($1, $2, $3, $4, 'running')`,
    [tenantId, run.runId, run.trigger, run.startedAt],
  );
}

export async function failRun(
  tenantId: string,
  pool: pg.Pool,
  runId: string,
  finishedAt: Date,
  errorCode: string,
): Promise<void> {
  await pool.query(
    `UPDATE ingest_runs SET status = 'failed', finished_at = $3, error_code = $4
     WHERE tenant_id = $1 AND run_id = $2`,
    [tenantId, runId, finishedAt, errorCode],
  );
}

export async function succeedRun(
  tenantId: string,
  pool: pg.Pool,
  finishedAt: Date,
  r: IngestResult,
): Promise<void> {
  await pool.query(
    `UPDATE ingest_runs SET status = 'succeeded', finished_at = $3,
       members_received = $4, members_inserted = $5, members_unchanged = $6, members_rejected = $7,
       claims_received = $8, claims_inserted = $9, claims_updated = $10, claims_unchanged = $11,
       claims_rejected = $12, golden_changed = $13
     WHERE tenant_id = $1 AND run_id = $2`,
    [
      tenantId, r.run_id, finishedAt,
      r.members.received, r.members.inserted, r.members.unchanged, r.members.rejected,
      r.claims.received, r.claims.inserted, r.claims.updated, r.claims.unchanged,
      r.claims.rejected, r.golden_records_changed,
    ],
  );
}

export async function allMemberIds(tenantId: string, client: pg.PoolClient): Promise<string[]> {
  const { rows } = await client.query<{ mbr_id: string }>(
    'SELECT DISTINCT mbr_id FROM member_versions WHERE tenant_id = $1',
    [tenantId],
  );
  return rows.map((r) => r.mbr_id);
}

function groupByMember<R extends { mbr_id: string }>(rows: readonly R[]): Map<string, R[]> {
  const groups = new Map<string, R[]>();
  for (const row of rows) {
    const group = groups.get(row.mbr_id);
    if (group) group.push(row);
    else groups.set(row.mbr_id, [row]);
  }
  return groups;
}

// Dates are cast to text below because pg would otherwise turn them into local-time
// Date objects, which can shift them by a day.

export async function loadVersions(
  tenantId: string,
  client: pg.PoolClient,
  mbrIds: readonly string[],
): Promise<Map<string, StoredVersion[]>> {
  const { rows } = await client.query<StoredVersion>(
    `SELECT source, schema_version, exported_at, mbr_id, snapshot_date::text, content_hash, warnings, raw
     FROM member_versions WHERE tenant_id = $1 AND mbr_id = ANY($2)`,
    [tenantId, mbrIds],
  );
  return groupByMember(rows);
}

export async function loadSuppressions(
  tenantId: string,
  client: pg.PoolClient,
  mbrIds: readonly string[],
): Promise<Map<string, Suppression>> {
  const { rows } = await client.query<{ mbr_id: string; dnc: boolean; deceased: boolean }>(
    `SELECT mbr_id, bool_or(kind = 'do_not_contact') AS dnc, bool_or(kind = 'deceased') AS deceased
     FROM suppressions WHERE tenant_id = $1 AND mbr_id = ANY($2) GROUP BY mbr_id`,
    [tenantId, mbrIds],
  );
  return new Map(rows.map((r) => [r.mbr_id, { doNotContact: r.dnc, deceased: r.deceased }]));
}

export async function loadClaims(
  tenantId: string,
  client: pg.PoolClient,
  mbrIds: readonly string[],
): Promise<Map<string, Claim[]>> {
  const { rows } = await client.query<Claim & { mbr_id: string }>(
    `SELECT mbr_id, code, service_date::text AS "serviceDate", note
     FROM claims WHERE tenant_id = $1 AND mbr_id = ANY($2)`,
    [tenantId, mbrIds],
  );
  return groupByMember(rows);
}
