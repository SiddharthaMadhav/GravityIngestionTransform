import { contactability, type Contactability } from './contactability.js';
import { effectiveGaps } from './gaps.js';
import { pickWinner } from './merge.js';
import { careManagerId } from './normalise.js';
import type { Claim, MemberVersion, RiskLevel, Suppression } from './types.js';

export interface GoldenRecord<V extends MemberVersion = MemberVersion> {
  winner: V;
  careManagerId: string | null;
  riskLevel: RiskLevel;
  openGaps: string[];
  contact: Contactability;
}

/** One member's golden record, built from everything stored about them. */
export function buildGolden<V extends MemberVersion>(
  versions: readonly [V, ...V[]],
  suppression: Suppression,
  claims: readonly Claim[],
): GoldenRecord<V> {
  const winner = pickWinner(versions);
  return {
    winner,
    careManagerId: careManagerId(winner.careManager),
    riskLevel: winner.riskLevel,
    openGaps: effectiveGaps(winner.openGaps, winner.snapshotDate, claims),
    contact: contactability(winner, suppression),
  };
}
