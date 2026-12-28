import type { MemberVersion } from './types.js';

type MergeKey = Pick<MemberVersion, 'lastContactAt' | 'snapshotDate' | 'contentHash'>;

/**
 * Positive when `a` beats `b`. Order: newest last_contact_at (as an instant,
 * null oldest), then later snapshot_date, then higher content hash.
 */
export function compareVersions(a: MergeKey, b: MergeKey): number {
  const aTime = a.lastContactAt?.getTime() ?? -Infinity;
  const bTime = b.lastContactAt?.getTime() ?? -Infinity;
  if (aTime !== bTime) return aTime > bTime ? 1 : -1;
  // YYYY-MM-DD dates and hex hashes sort correctly as plain strings.
  if (a.snapshotDate !== b.snapshotDate) return a.snapshotDate > b.snapshotDate ? 1 : -1;
  if (a.contentHash !== b.contentHash) return a.contentHash > b.contentHash ? 1 : -1;
  return 0;
}

type ClaimKey = { received_date: string; content_hash: string };

/** Positive when `a` replaces `b`, for two rows about the same claim. */
export function compareClaims(a: ClaimKey, b: ClaimKey): number {
  if (a.received_date !== b.received_date) return a.received_date > b.received_date ? 1 : -1;
  if (a.content_hash !== b.content_hash) return a.content_hash > b.content_hash ? 1 : -1;
  return 0;
}

/** Picks from ALL stored versions, so the order they arrived in cannot matter. */
export function pickWinner<T extends MergeKey>(versions: readonly [T, ...T[]]): T {
  return versions.reduce((best, v) => (compareVersions(v, best) > 0 ? v : best));
}
