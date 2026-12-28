// Everything that knows the Atlasyn v2 field names lives in this file. It produces
// the same internal record as atlasyn-v1.ts. See data/schema_v2.md.
import { isValidMbrId, parseInstant } from '../domain/normalise.js';
import type { MemberVersion, RiskLevel, Suppression } from '../domain/types.js';
import {
  asRow,
  hasUnstorableText,
  isAfterSnapshot,
  isGapList,
  reportsDeath,
  text,
  timestampRejection,
} from './raw.js';

export const SOURCE = 'atlasyn-v2';

const RISK_BY_TIER = new Map<unknown, RiskLevel>([
  [4, 'Very High'],
  [3, 'High'],
  [2, 'Moderate'],
  [1, 'Low'],
]);

const LANGUAGE_CODES = new Map<unknown, string>([
  ['English', 'en'],
  ['Spanish', 'es'],
  ['Haitian Creole', 'ht'],
]);

const outreachStatus = (raw: unknown) => asRow(asRow(raw).consent).outreach_status;

/**
 * true = opted out, false = opted in, null = anything else, which is unknown consent.
 * Loose spelling is accepted only in the direction that blocks contact: "Opted-Out"
 * is an opt-out, but "Opted-In" is not permission.
 */
function optedOut(raw: unknown): boolean | null {
  const status = outreachStatus(raw);
  if (status === 'opted_in') return false;
  if (typeof status !== 'string') return null;
  return status.trim().toLowerCase().replace(/[\s-]+/g, '_') === 'opted_out' ? true : null;
}

/** null when v2 says nothing about the last contact. */
function lastContact(raw: unknown): { at: unknown; outcome: unknown } | null {
  const { at, outcome } = asRow(asRow(raw).last_contact);
  return at === null || at === undefined ? null : { at, outcome };
}

export function memberId(raw: unknown): string | null {
  const id = asRow(raw).member_id;
  return isValidMbrId(id) ? id : null;
}

/** Reason codes for refusing a row. The codes match v1 where the rule is the same. */
export function memberRejections(raw: unknown, now: Date): string[] {
  const row = asRow(raw);
  const reasons: (string | null)[] = [];
  if (memberId(raw) === null) reasons.push('invalid_mbr_id');
  reasons.push(
    row.source_updated_at === null || row.source_updated_at === undefined
      ? 'source_updated_at_missing'
      : timestampRejection('source_updated_at', row.source_updated_at, now),
  );
  const contact = lastContact(raw);
  if (contact) reasons.push(timestampRejection('last_contact_at', contact.at, now));
  if (!isGapList(row.care_gaps)) reasons.push('invalid_open_gaps');
  if (!RISK_BY_TIER.has(row.risk_tier)) reasons.push('unknown_risk_level');
  if (hasUnstorableText(raw)) reasons.push('unstorable_text');
  return reasons.filter((r) => r !== null);
}

export function memberWarnings(raw: unknown, snapshotDate: string): string[] {
  const warnings: string[] = [];
  const isOut = optedOut(raw);
  if (isOut === null) warnings.push('outreach_status_unknown');
  if (isOut && outreachStatus(raw) !== 'opted_out') warnings.push('outreach_status_not_exact');
  if (!LANGUAGE_CODES.has(asRow(raw).language)) warnings.push('unknown_language');
  if (isAfterSnapshot(lastContact(raw)?.at, snapshotDate)) warnings.push('last_contact_after_snapshot');
  return warnings;
}

/** Works on any row, including rejected ones: a bad date must not lose an opt-out. */
export function memberSuppression(raw: unknown): Suppression {
  return { doNotContact: optedOut(raw) === true, deceased: reportsDeath(asRow(raw).date_of_death) };
}

/**
 * Maps a row that passed memberRejections. v2 has no sex, birth year or channel
 * preferences; fillFromV1 adds them when the member also has a v1 version.
 */
export function mapMember(
  raw: unknown,
  snapshotDate: string,
  contentHash: string,
  exportedAt: Date | null,
): MemberVersion {
  const row = asRow(raw);
  const contact = lastContact(raw);
  const contactAt = parseInstant(contact?.at);
  const updatedAt = parseInstant(row.source_updated_at);
  const phone = text(row.phone_e164);
  const doNotContact = optedOut(raw);
  return {
    schemaVersion: '2',
    sourceUpdatedAt: updatedAt.ok ? updatedAt.instant : null,
    exportedAt,
    mbrId: row.member_id as string,
    snapshotDate,
    contentHash,
    firstName: text(row.given_name),
    lastName: text(row.family_name),
    sex: null,
    birthYear: null,
    preferredLanguage: LANGUAGE_CODES.get(row.language) ?? null,
    // Only US numbers can be dialled, and here the country code is always given.
    phone: phone?.startsWith('+1') ? phone : null,
    careManager: text(row.assigned_cm),
    riskLevel: RISK_BY_TIER.get(row.risk_tier) as RiskLevel,
    openGaps: row.care_gaps as string[],
    lastContactAt: contactAt.ok ? contactAt.instant : null,
    lastContactOutcome: text(contact?.outcome),
    // On its own, opted_in allows a phone call but not SMS.
    contactPrefs: { phone: doNotContact === false, sms: false, doNotContact },
  };
}
