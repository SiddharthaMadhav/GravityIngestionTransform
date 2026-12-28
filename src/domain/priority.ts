import { RISK_LEVELS, type RiskLevel } from './types.js';

export interface PriorityCandidate {
  mbrId: string;
  careManagerId: string | null;
  contactable: boolean;
  openGaps: readonly string[]; // effective gaps, after claims
  riskLevel: RiskLevel;
  lastContactAt: Date | null;
}

export type Ranked<T> = T & { rank: number; priorityReason: string };

/** 0 is the highest risk. */
export function riskRank(level: RiskLevel): number {
  return RISK_LEVELS.indexOf(level);
}

/**
 * Negative when `a` should be called first. One call can close two gaps, so gap
 * count leads; then clinical risk; then whoever has waited longest.
 */
export function comparePriority(a: PriorityCandidate, b: PriorityCandidate): number {
  if (a.openGaps.length !== b.openGaps.length) return b.openGaps.length - a.openGaps.length;
  const risk = riskRank(a.riskLevel) - riskRank(b.riskLevel);
  if (risk !== 0) return risk;
  const aTime = a.lastContactAt?.getTime() ?? -Infinity; // never contacted comes first
  const bTime = b.lastContactAt?.getTime() ?? -Infinity;
  if (aTime !== bTime) return aTime < bTime ? -1 : 1;
  return a.mbrId < b.mbrId ? -1 : a.mbrId > b.mbrId ? 1 : 0;
}

export function priorityReason(
  m: Pick<PriorityCandidate, 'openGaps' | 'riskLevel' | 'lastContactAt'>,
): string {
  const n = m.openGaps.length;
  const contact = m.lastContactAt
    ? `last contacted ${m.lastContactAt.toISOString().slice(0, 10)}`
    : 'never contacted';
  return `${n} open gap${n === 1 ? '' : 's'} (${m.openGaps.join(', ')}); ${m.riskLevel} risk; ${contact}`;
}

export function rankWorklist<T extends PriorityCandidate>(
  members: readonly T[],
  careManagerId: string,
): Ranked<T>[] {
  return members
    .filter((m) => m.careManagerId === careManagerId && m.contactable && m.openGaps.length > 0)
    .sort(comparePriority)
    .map((m, i) => ({ ...m, rank: i + 1, priorityReason: priorityReason(m) }));
}
