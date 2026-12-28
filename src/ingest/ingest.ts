import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { withTransaction } from '../db/pool.js';
import * as store from '../db/ingest.js';
import { clearGolden, upsertGolden } from '../db/golden.js';
import { compareClaims } from '../domain/merge.js';
import { buildGolden } from '../domain/golden.js';
import { canonicalJson, contentHash } from '../domain/normalise.js';
import * as atlasyn from './atlasyn-v1.js';
import type { IngestPayload } from './payload.js';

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
  const versions: store.VersionRow[] = [];
  const suppressions: store.SuppressionRow[] = [];
  const claims = new Map<string, store.ClaimRow>();
  const rejected: store.RejectedRow[] = [];
  const touched = new Set<string>();
  let membersReceived = 0;

  for (const page of payload.member_pages) {
    for (const raw of page.data) {
      membersReceived++;
      const hash = contentHash(raw);
      const mbrId = atlasyn.memberId(raw);
      const reasons = atlasyn.memberRejections(raw, now);
      const warnings = atlasyn.memberWarnings(raw, page.snapshot_date);

      // Before the reject check: a refused row can still carry an opt-out.
      if (mbrId !== null) {
        touched.add(mbrId);
        const s = atlasyn.memberSuppression(raw);
        if (s.doNotContact) suppressions.push({ mbr_id: mbrId, kind: 'do_not_contact', content_hash: hash });
        if (s.deceased) suppressions.push({ mbr_id: mbrId, kind: 'deceased', content_hash: hash });
      }

      if (mbrId === null || reasons.length > 0) {
        rejected.push({ kind: 'member', content_hash: hash, reasons, warnings, raw: canonicalJson(raw) });
        continue;
      }
      versions.push({
        mbr_id: mbrId,
        snapshot_date: page.snapshot_date,
        content_hash: hash,
        last_contact_at: atlasyn.mapMember(raw, page.snapshot_date, hash).lastContactAt,
        warnings,
        raw,
      });
    }
  }

  for (const raw of payload.claims.data) {
    const hash = contentHash(raw);
    const reasons = atlasyn.claimRejections(raw);
    if (reasons.length > 0) {
      rejected.push({ kind: 'claim', content_hash: hash, reasons, warnings: [], raw: canonicalJson(raw) });
      continue;
    }
    const c = atlasyn.mapClaim(raw);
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

  return { versions, suppressions, claims: [...claims.values()], rejected, touched: [...touched], membersReceived };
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
      ...atlasyn.mapMember(v.raw, v.snapshot_date, v.content_hash),
      source: v.source,
      warnings: v.warnings,
    }));
    const [first, ...rest] = mapped;
    if (!first) continue;
    golden.push(
      buildGolden(
        [first, ...rest],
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

  const inserted = await store.insertVersions(tenantId, client, atlasyn.SOURCE, runId, batch.versions);
  await store.insertSuppressions(tenantId, client, runId, batch.suppressions);
  const claims = await store.upsertClaims(tenantId, client, runId, batch.claims);
  await store.insertRejected(tenantId, client, atlasyn.SOURCE, runId, batch.rejected);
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
