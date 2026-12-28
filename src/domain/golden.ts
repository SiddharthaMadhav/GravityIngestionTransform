import { contactability, type Contactability } from './contactability.js';
import { effectiveGaps } from './gaps.js';
import { chooseVersions, fillFromV1 } from './merge.js';
import { careManagerId } from './normalise.js';
import type { Claim, MemberVersion, RiskLevel, Suppression } from './types.js';

export interface GoldenRecord<V extends MemberVersion = MemberVersion> {
  winner: V;
  careManagerId: string | null;
  riskLevel: RiskLevel;
  openGaps: string[];
  contact: Contactability;
  nameMismatch: boolean;
}

/** Members match on ID alone, so a different name is reported but changes nothing. */
function namesDiffer(a: MemberVersion, b: MemberVersion): boolean {
  const clean = (s: string | null) => s?.normalize('NFC').trim().toLowerCase();
  const differ = (x: string | null, y: string | null) => x !== null && y !== null && clean(x) !== clean(y);
  return differ(a.firstName, b.firstName) || differ(a.lastName, b.lastName);
}

/** One member's golden record, built from everything stored about them. */
export function buildGolden<V extends MemberVersion>(
  versions: readonly V[],
  suppression: Suppression,
  claims: readonly Claim[],
): GoldenRecord<V> {
  const { winner: chosen, v1, v2 } = chooseVersions(versions);
  const winner = chosen === v2 && v1 ? fillFromV1(chosen, v1) : chosen;
  return {
    winner,
    careManagerId: careManagerId(winner.careManager),
    riskLevel: winner.riskLevel,
    openGaps: effectiveGaps(winner.openGaps, winner.snapshotDate, claims),
    contact: contactability(winner, suppression),
    nameMismatch: v1 !== null && v2 !== null && namesDiffer(v1, v2),
  };
}
