import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { withTransaction } from '../db/pool.js';
import * as store from '../db/ingest.js';
import { clearGolden, upsertGolden } from '../db/golden.js';
import { compareClaims } from '../domain/merge.js';
import { buildGolden } from '../domain/golden.js';
import { canonicalJson, contentHash, parseInstant } from '../domain/normalise.js';
import type { MemberVersion, Suppression } from '../domain/types.js';
import * as v1 from './atlasyn-v1.js';
import * as v2 from './atlasyn-v2.js';
import type { IngestPayload } from './payload.js';

interface MemberMapper {
  SOURCE: string;
  memberId(raw: unknown): string | null;
  memberRejections(raw: unknown, now: Date): string[];
  memberWarnings(raw: unknown, snapshotDate: string): string[];
  memberSuppression(raw: unknown): Suppression;
  mapMember(raw: unknown, snapshotDate: string, hash: string, exportedAt: Date | null): MemberVersion;
}

const MAPPERS: Record<MemberVersion['schemaVersion'], MemberMapper> = { '1': v1, '2': v2 };

type Page = IngestPayload['member_pages'][number];

/** The parts of a page that every schema has. */
function readPage(page: Page) {
  if (page.schema_version !== '2') {
    return { schemaVersion: '1' as const, snapshotDate: page.snapshot_date, exportedAt: null, rows: page.data };
  }
  const exported = parseInstant(page.exported_at);
  if (!exported.ok) throw new Error('payloadSchema lets only valid timestamps through');
  const snapshotDate = exported.instant.toISOString().slice(0, 10); // the UTC date
  return { schemaVersion: '2' as const, snapshotDate, exportedAt: exported.instant, rows: page.members };
}

export interface IngestResult {
  run_id: string;
  members: { received: number; inserted: number; unchanged: number; rejected: number };
  claims: { received: number; inserted: number; updated: number; unchanged: number; rejected: number };
  golden_records_changed: number;
}

export interface IngestOptions {
  trigger: string;
  now: () => Date; // injected so the "timestamp in the future" rule can be tested
}

/** Sorts every row into what will be stored. Does not touch the database. */
function classify(payload: IngestPayload, now: Date) {
  const versions = new Map<string, store.VersionRow>();
  const suppressions: store.SuppressionRow[] = [];
  const claims = new Map<string, store.ClaimRow>();
  const rejected: store.RejectedRow[] = [];
  const touched = new Set<string>();
  let membersReceived = 0;

  for (const page of payload.member_pages) {
    const { schemaVersion, snapshotDate, exportedAt, rows } = readPage(page);
    const mapper = MAPPERS[schemaVersion];
    const source = mapper.SOURCE;
    for (const raw of rows) {
      membersReceived++;
      const hash = contentHash(raw);
      const mbrId = mapper.memberId(raw);
      const reasons = mapper.memberRejections(raw, now);
      const warnings = mapper.memberWarnings(raw, snapshotDate);

      // Before the reject check: a refused row can still carry an opt-out.
      if (mbrId !== null) {
        touched.add(mbrId);
        const s = mapper.memberSuppression(raw);
        if (s.doNotContact) suppressions.push({ mbr_id: mbrId, kind: 'do_not_contact', content_hash: hash });
        if (s.deceased) suppressions.push({ mbr_id: mbrId, kind: 'deceased', content_hash: hash });
      }

      if (mbrId === null || reasons.length > 0) {
        rejected.push({ source, kind: 'member', content_hash: hash, reasons, warnings, raw: canonicalJson(raw) });
        continue;
      }
      // One upsert cannot touch the same version twice, so settle repeats here.
      const key = JSON.stringify([source, mbrId, snapshotDate, hash]);
      const seen = versions.get(key);
      if (seen && (seen.exported_at?.getTime() ?? 0) >= (exportedAt?.getTime() ?? 0)) continue;
      const mapped = mapper.mapMember(raw, snapshotDate, hash, exportedAt);
      versions.set(key, {
        source,
        schema_version: schemaVersion,
        mbr_id: mbrId,
        snapshot_date: snapshotDate,
        content_hash: hash,
        last_contact_at: mapped.lastContactAt,
        source_updated_at: mapped.sourceUpdatedAt,
        exported_at: exportedAt,
        warnings,
        raw,
      });
    }
  }

  for (const raw of payload.claims.data) {
    const hash = contentHash(raw);
    const reasons = v1.claimRejections(raw);
    if (reasons.length > 0) {
      rejected.push({ source: v1.SOURCE, kind: 'claim', content_hash: hash, reasons, warnings: [], raw: canonicalJson(raw) });
      continue;
    }
    const c = v1.mapClaim(raw);
    touched.add(c.mbrId);
    const row: store.ClaimRow = {
      mbr_id: c.mbrId,
      code: c.code,
      service_date: c.serviceDate,
      received_date: c.receivedDate,
      note: c.note,
      content_hash: hash,
      raw,
    };
    // One upsert cannot touch the same claim twice, so settle repeats here.
    const key = JSON.stringify([c.mbrId, c.code, c.serviceDate]);
    const seen = claims.get(key);
    if (!seen || compareClaims(row, seen) > 0) claims.set(key, row);
  }

  return {
    versions: [...versions.values()],
    suppressions,
    claims: [...claims.values()],
    rejected,
    touched: [...touched],
    membersReceived,
  };
}

/** Rebuilds the golden records of these members and returns how many changed. */
export async function recompute(
  tenantId: string,
  client: pg.PoolClient,
  mbrIds: readonly string[],
): Promise<number> {
  const versions = await store.loadVersions(tenantId, client, mbrIds);
  const suppressions = await store.loadSuppressions(tenantId, client, mbrIds);
  const claims = await store.loadClaims(tenantId, client, mbrIds);

  const golden = [];
  for (const [mbrId, stored] of versions) {
    const mapped = stored.map((v) => ({
      ...MAPPERS[v.schema_version].mapMember(v.raw, v.snapshot_date, v.content_hash, v.exported_at),
      source: v.source,
      warnings: v.warnings,
    }));
    golden.push(
      buildGolden(
        mapped,
        suppressions.get(mbrId) ?? { doNotContact: false, deceased: false },
        claims.get(mbrId) ?? [],
      ),
    );
  }
  return upsertGolden(tenantId, client, golden);
}

/** Empties golden_members for a tenant and derives it again from the stored inputs. */
export async function rebuildGolden(tenantId: string, pool: pg.Pool): Promise<number> {
  return withTransaction(pool, async (client) => {
    await store.lockTenant(tenantId, client);
    await clearGolden(tenantId, client);
    return recompute(tenantId, client, await store.allMemberIds(tenantId, client));
  });
}

/** A code that is safe to store and show: never a message, which can quote member data. */
function safeErrorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? `db_${code}` : 'internal_error';
}

/**
 * Stores one batch and updates the golden records in one transaction. The run row
 * is written outside it, so a failure rolls back all data but is still recorded.
 */
export async function ingest(
  tenantId: string,
  pool: pg.Pool,
  payload: IngestPayload,
  options: IngestOptions,
): Promise<IngestResult> {
  const startedAt = options.now();
  const runId = randomUUID();
  await store.startRun(tenantId, pool, { runId, trigger: options.trigger, startedAt });

  let result: IngestResult;
  try {
    const batch = classify(payload, startedAt);
    result = await withTransaction(pool, (client) => storeBatch(tenantId, client, runId, payload, batch));
  } catch (err) {
    // If this write fails too (database gone), the run stays "running". That is
    // harmless: only the advisory lock blocks other ingests, and it is already free.
    await store.failRun(tenantId, pool, runId, options.now(), safeErrorCode(err)).catch(() => {});
    throw err;
  }
  // Outside the try: the data is committed by now, so this must never say "failed".
  await store.succeedRun(tenantId, pool, options.now(), result);
  return result;
}

async function storeBatch(
  tenantId: string,
  client: pg.PoolClient,
  runId: string,
  payload: IngestPayload,
  batch: ReturnType<typeof classify>,
): Promise<IngestResult> {
  await store.lockTenant(tenantId, client);

  const inserted = await store.insertVersions(tenantId, client, runId, batch.versions);
  await store.insertSuppressions(tenantId, client, runId, batch.suppressions);
  const claims = await store.upsertClaims(tenantId, client, runId, batch.claims);
  await store.insertRejected(tenantId, client, runId, batch.rejected);
  // Every member mentioned, not only those with new rows, so replaying a file
  // also repairs golden records after a rule change.
  const goldenChanged = await recompute(tenantId, client, batch.touched);

  const membersRejected = batch.rejected.filter((r) => r.kind === 'member').length;
  const claimsReceived = payload.claims.data.length;
  const claimsRejected = batch.rejected.length - membersRejected;
  return {
    run_id: runId,
    members: {
      received: batch.membersReceived,
      inserted,
      unchanged: batch.membersReceived - inserted - membersRejected,
      rejected: membersRejected,
    },
    claims: {
      received: claimsReceived,
      inserted: claims.inserted,
      updated: claims.updated,
      unchanged: claimsReceived - claims.inserted - claims.updated - claimsRejected,
      rejected: claimsRejected,
    },
    golden_records_changed: goldenChanged,
  };
}
