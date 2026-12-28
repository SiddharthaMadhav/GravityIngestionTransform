import type pg from 'pg';
import type { RiskLevel } from '../domain/types.js';

/** A golden record as stored. The contact fields come from contactability(). */
export interface MemberRow {
  member_ref: string;
  mbr_id: string;
  first_name: string | null;
  last_name: string | null;
  sex: string | null;
  birth_year: number | null;
  preferred_language: string | null;
  care_manager_id: string | null;
  care_manager_name: string | null;
  risk_level: RiskLevel;
  open_gaps: string[];
  last_contact_at: Date | null;
  last_contact_outcome: string | null;
  contactable: boolean;
  contact_block_reasons: string[];
  phone: string | null;
  phone_status: string;
  allowed_channels: string[];
  warnings: string[];
  winner_source: string;
  winner_snapshot_date: string;
}

const SELECT = `
  SELECT r.member_ref, g.mbr_id, g.first_name, g.last_name, g.sex, g.birth_year,
         g.preferred_language, g.care_manager_id, g.care_manager_name, g.risk_level,
         g.open_gaps, g.last_contact_at, g.last_contact_outcome, g.contactable,
         g.contact_block_reasons, g.phone, g.phone_status, g.allowed_channels, g.warnings,
         g.winner_source, g.winner_snapshot_date::text
  FROM golden_members g
  JOIN member_refs r ON r.tenant_id = g.tenant_id AND r.mbr_id = g.mbr_id
  WHERE g.tenant_id = $1`;

export async function findByMbrId(
  tenantId: string,
  pool: pg.Pool,
  mbrId: string,
): Promise<MemberRow | null> {
  const { rows } = await pool.query<MemberRow>(`${SELECT} AND g.mbr_id = $2`, [tenantId, mbrId]);
  return rows[0] ?? null;
}

export async function findByRef(
  tenantId: string,
  pool: pg.Pool,
  memberRef: string,
): Promise<MemberRow | null> {
  const { rows } = await pool.query<MemberRow>(`${SELECT} AND r.member_ref = $2`, [tenantId, memberRef]);
  return rows[0] ?? null;
}

export interface SearchFilters {
  careManagerId?: string | undefined;
  gap?: string | undefined;
  riskLevel?: RiskLevel | undefined;
  contactable?: boolean | undefined;
  after?: string | undefined; // the last member_ref of the previous page
  limit: number;
}

/** Ordered by member_ref, so the paging cursor in the URL carries no member data. */
export async function searchMembers(
  tenantId: string,
  pool: pg.Pool,
  f: SearchFilters,
): Promise<MemberRow[]> {
  const params: unknown[] = [tenantId];
  const where: string[] = [];
  const add = (condition: string, value: unknown) => {
    if (value === undefined) return;
    params.push(value);
    where.push(`AND ${condition.replace('?', `$${params.length}`)}`);
  };
  add('g.care_manager_id = ?', f.careManagerId);
  add('g.open_gaps @> ARRAY[?::text]', f.gap);
  add('g.risk_level = ?', f.riskLevel);
  add('g.contactable = ?', f.contactable);
  add('r.member_ref > ?', f.after);
  params.push(f.limit);
  const { rows } = await pool.query<MemberRow>(
    `${SELECT} ${where.join(' ')} ORDER BY r.member_ref LIMIT $${params.length}`,
    params,
  );
  return rows;
}

/**
 * The top of a care manager's worklist. The ORDER BY is the same rule as
 * comparePriority, written in SQL so the index can stop after `limit` rows.
 */
export async function topPriorities(
  tenantId: string,
  pool: pg.Pool,
  careManagerId: string,
  limit: number,
): Promise<MemberRow[]> {
  const { rows } = await pool.query<MemberRow>(
    `${SELECT} AND g.care_manager_id = $2 AND g.contactable AND g.open_gap_count > 0
     ORDER BY g.open_gap_count DESC, g.risk_rank, g.last_contact_at NULLS FIRST, g.mbr_id
     LIMIT $3`,
    [tenantId, careManagerId, limit],
  );
  return rows;
}

export interface CareManagerRow {
  care_manager_id: string;
  display_name: string;
  worklist_count: number;
}

/** All care managers, or just one. The count matches their priority list. */
export async function careManagers(
  tenantId: string,
  pool: pg.Pool,
  careManagerId?: string,
): Promise<CareManagerRow[]> {
  const { rows } = await pool.query<CareManagerRow>(
    `SELECT care_manager_id, max(care_manager_name) AS display_name,
            count(*) FILTER (WHERE contactable AND open_gap_count > 0)::int AS worklist_count
     FROM golden_members
     WHERE tenant_id = $1 AND care_manager_id IS NOT NULL
       AND ($2::text IS NULL OR care_manager_id = $2)
     GROUP BY care_manager_id ORDER BY care_manager_id`,
    [tenantId, careManagerId ?? null],
  );
  return rows;
}

/** Records who saw which members. */
export async function recordAccess(
  tenantId: string,
  pool: pg.Pool,
  entry: { keyId: string; action: string; requestId: string; memberRefs: readonly string[] },
): Promise<void> {
  if (entry.memberRefs.length === 0) return;
  await pool.query(
    `INSERT INTO access_audit (tenant_id, key_id, action, request_id, member_ref)
     SELECT $1, $2, $3, $4, unnest($5::uuid[])`,
    [tenantId, entry.keyId, entry.action, entry.requestId, entry.memberRefs],
  );
}
