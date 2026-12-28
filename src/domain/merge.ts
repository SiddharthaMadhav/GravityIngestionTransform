import type { MemberVersion } from './types.js';

type V1Key = Pick<MemberVersion, 'lastContactAt' | 'snapshotDate' | 'contentHash'>;
type V2Key = Pick<MemberVersion, 'sourceUpdatedAt' | 'exportedAt' | 'contentHash'>;

const time = (d: Date | null) => d?.getTime() ?? -Infinity;

/**
 * v1 against v1. Positive when `a` beats `b`. Order: newest last_contact_at (as an
 * instant, null oldest), then later snapshot_date, then higher content hash.
 */
export function compareVersions(a: V1Key, b: V1Key): number {
  const [aTime, bTime] = [time(a.lastContactAt), time(b.lastContactAt)];
  if (aTime !== bTime) return aTime > bTime ? 1 : -1;
  // YYYY-MM-DD dates and hex hashes sort correctly as plain strings.
  if (a.snapshotDate !== b.snapshotDate) return a.snapshotDate > b.snapshotDate ? 1 : -1;
  if (a.contentHash !== b.contentHash) return a.contentHash > b.contentHash ? 1 : -1;
  return 0;
}

/** v2 against v2: newest source_updated_at, then exported_at, then higher content hash. */
export function compareV2Versions(a: V2Key, b: V2Key): number {
  const [aUpdated, bUpdated] = [time(a.sourceUpdatedAt), time(b.sourceUpdatedAt)];
  if (aUpdated !== bUpdated) return aUpdated > bUpdated ? 1 : -1;
  const [aExported, bExported] = [time(a.exportedAt), time(b.exportedAt)];
  if (aExported !== bExported) return aExported > bExported ? 1 : -1;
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

function best<T>(versions: readonly T[], compare: (a: T, b: T) => number): T | null {
  return versions.reduce<T | null>((top, v) => (top === null || compare(v, top) > 0 ? v : top), null);
}

/**
 * Finds the best v1 and the best v2 version, and which of them wins. Looks at ALL
 * stored versions, so the order they arrived in cannot matter.
 *
 * v2 beats v1 only when Atlasyn changed the record on a later UTC day than the
 * member's latest v1 snapshot. Otherwise v1 had already seen that change, and the v2
 * row is a replay of older data. last_contact_at plays no part between schemas.
 */
export function chooseVersions<T extends MemberVersion>(
  versions: readonly T[],
): { winner: T; v1: T | null; v2: T | null } {
  const allV1 = versions.filter((v) => v.schemaVersion === '1');
  const v1 = best(allV1, compareVersions);
  const v2 = best(versions.filter((v) => v.schemaVersion === '2'), compareV2Versions);

  const updatedOn = v2?.sourceUpdatedAt?.toISOString().slice(0, 10) ?? '';
  const v2Wins = v2 !== null && allV1.every((v) => updatedOn > v.snapshotDate);
  const winner = v2Wins ? v2 : v1;
  if (!winner) throw new Error('a member needs at least one version');
  return { winner, v1, v2 };
}

/** Fills in what a winning v2 version cannot say, from the member's best v1 version. */
export function fillFromV1<T extends MemberVersion>(v2: T, v1: MemberVersion): T {
  // Time and outcome move together: they describe the same call.
  const lastContact =
    v2.lastContactAt === null
      ? { lastContactAt: v1.lastContactAt, lastContactOutcome: v1.lastContactOutcome }
      : {};
  return {
    ...v2,
    ...lastContact,
    sex: v1.sex,
    birthYear: v1.birthYear,
    contactPrefs: {
      phone: v1.contactPrefs.phone,
      sms: v1.contactPrefs.sms,
      doNotContact: v2.contactPrefs.doNotContact,
    },
  };
}
