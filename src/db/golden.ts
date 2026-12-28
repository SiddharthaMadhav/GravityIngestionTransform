import type pg from 'pg';
import type { GoldenRecord } from '../domain/golden.js';
import { riskRank } from '../domain/priority.js';
import type { MemberVersion } from '../domain/types.js';

export type SourcedVersion = MemberVersion & { source: string; warnings: string[] };

// Every derived column, listed once and used for the insert, the update and the
// "did anything change" check, so a new column cannot be missed in one of them.
const COLUMNS = {
  first_name: 'text',
  last_name: 'text',
  sex: 'text',
  birth_year: 'int',
  preferred_language: 'text',
  care_manager_id: 'text',
  care_manager_name: 'text',
  risk_level: 'text',
  risk_rank: 'smallint',
  open_gaps: 'text[]',
  open_gap_count: 'int',
  last_contact_at: 'timestamptz',
  last_contact_outcome: 'text',
  contactable: 'boolean',
  contact_block_reasons: 'text[]',
  phone: 'text',
  phone_status: 'text',
  allowed_channels: 'text[]',
  warnings: 'text[]',
  winner_source: 'text',
  winner_snapshot_date: 'date',
  winner_content_hash: 'text',
} as const;

type GoldenRow = { mbr_id: string } & Record<keyof typeof COLUMNS, unknown>;

function toRow(g: GoldenRecord<SourcedVersion>): GoldenRow {
  const w = g.winner;
  return {
    mbr_id: w.mbrId,
    first_name: w.firstName,
    last_name: w.lastName,
    sex: w.sex,
    birth_year: w.birthYear,
    preferred_language: w.preferredLanguage,
    care_manager_id: g.careManagerId,
    care_manager_name: w.careManager?.normalize('NFC') ?? null,
    risk_level: g.riskLevel,
    risk_rank: riskRank(g.riskLevel),
    open_gaps: g.openGaps,
    open_gap_count: g.openGaps.length,
    last_contact_at: w.lastContactAt,
    last_contact_outcome: w.lastContactOutcome,
    ...g.contact,
    warnings: w.warnings,
    winner_source: w.source,
    winner_snapshot_date: w.snapshotDate,
    winner_content_hash: w.contentHash,
  };
}

const names = Object.keys(COLUMNS);
const list = (prefix: string) => names.map((n) => prefix + n).join(', ');

const UPSERT = `
  INSERT INTO golden_members AS g (tenant_id, mbr_id, ${list('')})
  SELECT $1, r.mbr_id, ${list('r.')}
  FROM jsonb_to_recordset($2::jsonb) AS r(
    mbr_id text, ${Object.entries(COLUMNS).map(([n, type]) => `${n} ${type}`).join(', ')})
  ON CONFLICT (tenant_id, mbr_id) DO UPDATE SET
    ${names.map((n) => `${n} = excluded.${n}`).join(', ')}, updated_at = now()
  WHERE (${list('g.')}) IS DISTINCT FROM (${list('excluded.')})`;

/** Writes golden records and returns how many changed. member_ref is never touched. */
export async function upsertGolden(
  tenantId: string,
  client: pg.PoolClient,
  records: readonly GoldenRecord<SourcedVersion>[],
): Promise<number> {
  const res = await client.query(UPSERT, [tenantId, JSON.stringify(records.map(toRow))]);
  return res.rowCount ?? 0;
}
