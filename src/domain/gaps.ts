import type { Claim } from './types.js';

/**
 * The winner's open gaps minus those closed by a claim. A claim counts only when
 * its service date is in the same calendar year as the winner's snapshot.
 */
export function effectiveGaps(
  openGaps: readonly string[],
  snapshotDate: string,
  claims: readonly Claim[],
): string[] {
  const year = snapshotDate.slice(0, 4);
  const closed = new Set(
    claims
      .filter((c) => c.note === 'closes_gap' && c.serviceDate.slice(0, 4) === year)
      .map((c) => c.code),
  );
  // The Set also drops a repeated code, which would inflate the priority ranking.
  return [...new Set(openGaps)].filter((gap) => !closed.has(gap));
}
