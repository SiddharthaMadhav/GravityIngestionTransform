import type pg from 'pg';
import { ensureTenant } from '../../src/db/tenants.js';
import { migrate } from '../../src/db/migrate.js';
import { ingest } from '../../src/ingest/ingest.js';
import { payloadSchema } from '../../src/ingest/payload.js';
import { createTestDatabase } from '../helpers.js';

export const NOW = new Date('2026-12-28T12:00:00Z');
export const ID = 'SYN-M-000001';

export async function setup(tenants = ['t1']) {
  const db = await createTestDatabase();
  await migrate(db.pool);
  for (const t of tenants) await ensureTenant(t, db.pool, t);
  return db;
}

/** A valid Atlasyn member row; pass overrides, including wrong types. */
export function memberRow(over: Record<string, unknown> = {}) {
  return {
    mbr_id: ID,
    first_name: 'Test',
    last_name: 'Member',
    sex: 'F',
    birth_year: 1960,
    preferred_language: 'en',
    phone: '(303) 555-0101',
    care_manager: 'Alvarez R.',
    risk_level: 'Moderate',
    open_gaps: ['CBP', 'BCS-E'],
    last_contact_at: '2026-10-01T12:00:00Z',
    last_contact_outcome: 'voicemail',
    contact_prefs: { phone: true, sms: true, do_not_contact: false },
    deceased_date: null,
    ...over,
  };
}

export const prefs = (do_not_contact: unknown) => ({ phone: true, sms: true, do_not_contact });

export function claimRow(over: Record<string, unknown> = {}) {
  return {
    mbr_id: ID,
    code: 'CBP',
    service_date: '2026-12-01',
    received_date: '2026-12-05',
    note: 'closes_gap',
    ...over,
  };
}

export function send(
  pool: pg.Pool,
  input: { members?: unknown[]; claims?: unknown[]; snapshot?: string; tenant?: string; now?: Date },
) {
  const payload = payloadSchema.parse({
    member_pages: [{ snapshot_date: input.snapshot ?? '2026-12-21', data: input.members ?? [] }],
    claims: { data: input.claims ?? [] },
  });
  return ingest(input.tenant ?? 't1', pool, payload, { trigger: 'test', now: () => input.now ?? NOW });
}

export async function golden(pool: pg.Pool, mbrId = ID, tenant = 't1') {
  const { rows } = await pool.query(
    'SELECT * FROM golden_members JOIN member_refs USING (tenant_id, mbr_id) WHERE tenant_id = $1 AND mbr_id = $2',
    [tenant, mbrId],
  );
  return rows[0];
}

/** Everything an ingest stores except the run history, for before/after checks. */
export async function snapshot(pool: pg.Pool) {
  const state: Record<string, unknown[]> = {};
  for (const table of ['member_versions', 'suppressions', 'claims', 'rejected_rows', 'member_refs', 'golden_members']) {
    state[table] = (await pool.query(`SELECT t::text AS row FROM ${table} t ORDER BY 1`)).rows;
  }
  return state;
}
