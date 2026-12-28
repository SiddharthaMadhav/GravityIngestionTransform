import type pg from 'pg';
import type { Claim, Suppression } from '../domain/types.js';
import type { IngestResult } from '../ingest/ingest.js';

// Batches are sent as one JSON parameter and unpacked by jsonb_to_recordset, so
// each function is a single statement however many rows there are.

export interface VersionRow {
  mbr_id: string;
  snapshot_date: string;
  content_hash: string;
  last_contact_at: Date | null;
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
  kind: 'member' | 'claim';
  content_hash: string;
  reasons: string[];
  warnings: string[];
  raw: string;
}

export interface StoredVersion {
  source: string;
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

/** Returns how many versions were new. */
export async function insertVersions(
  tenantId: string,
  client: pg.PoolClient,
  source: string,
  runId: string,
  rows: readonly VersionRow[],
): Promise<number> {
  const res = await client.query(
    `INSERT INTO member_versions
       (tenant_id, source, mbr_id, snapshot_date, content_hash, last_contact_at, warnings, raw, first_run_id)
     SELECT $1, $2, r.mbr_id, r.snapshot_date, r.content_hash, r.last_contact_at, r.warnings, r.raw, $3
     FROM jsonb_to_recordset($4::jsonb) AS r(
       mbr_id text, snapshot_date date, content_hash text, last_contact_at timestamptz, warnings text[], raw jsonb)
     ON CONFLICT DO NOTHING`,
    [tenantId, source, runId, JSON.stringify(rows)],
  );
  return res.rowCount ?? 0;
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
  source: string,
  runId: string,
  rows: readonly RejectedRow[],
): Promise<void> {
  await client.query(
    `INSERT INTO rejected_rows (tenant_id, source, kind, content_hash, reasons, warnings, raw, first_run_id)
     SELECT $1, $2, r.kind, r.content_hash, r.reasons, r.warnings, r.raw, $3
     FROM jsonb_to_recordset($4::jsonb) AS r(
       kind text, content_hash text, reasons text[], warnings text[], raw text)
     ON CONFLICT DO NOTHING`,
    [tenantId, source, runId, JSON.stringify(rows)],
  );
}

export async function insertRun(
  tenantId: string,
  client: pg.PoolClient,
  run: { trigger: string; startedAt: Date; finishedAt: Date },
  r: IngestResult,
): Promise<void> {
  await client.query(
    `INSERT INTO ingest_runs
       (tenant_id, run_id, trigger, started_at, finished_at,
        members_received, members_inserted, members_unchanged, members_rejected,
        claims_received, claims_inserted, claims_updated, claims_unchanged, claims_rejected,
        golden_changed)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      tenantId, r.run_id, run.trigger, run.startedAt, run.finishedAt,
      r.members.received, r.members.inserted, r.members.unchanged, r.members.rejected,
      r.claims.received, r.claims.inserted, r.claims.updated, r.claims.unchanged, r.claims.rejected,
      r.golden_records_changed,
    ],
  );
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
    `SELECT source, mbr_id, snapshot_date::text, content_hash, warnings, raw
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
