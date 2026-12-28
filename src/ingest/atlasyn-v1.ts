// Everything that knows the Atlasyn v1 field names lives in this file. A later
// source schema needs a new file like this one and nothing else.
import { parseDoNotContact } from '../domain/contactability.js';
import { canonicalJson, isValidDate, isValidMbrId, parseInstant } from '../domain/normalise.js';
import { RISK_LEVELS, type MemberVersion, type RiskLevel, type Suppression } from '../domain/types.js';

export const SOURCE = 'atlasyn-v1';

const DAY_MS = 24 * 60 * 60 * 1000;

type Row = Record<string, unknown>;

export interface MappedClaim {
  mbrId: string;
  code: string;
  serviceDate: string;
  receivedDate: string;
  note: string;
}

function asRow(value: unknown): Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function bool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/** Postgres cannot store NUL or half of a surrogate pair, so one would fail the batch. */
function hasUnstorableText(raw: unknown): boolean {
  return /(?<!\\)(?:\\\\)*\\u(?:0000|d[89a-f])/.test(canonicalJson(raw));
}

/** The row's member ID, or null when it is missing or malformed. */
export function memberId(raw: unknown): string | null {
  const id = asRow(raw).mbr_id;
  return isValidMbrId(id) ? id : null;
}

/** Reason codes for refusing a member row. Empty means the row is accepted. */
export function memberRejections(raw: unknown, now: Date): string[] {
  const row = asRow(raw);
  const reasons: string[] = [];
  if (memberId(raw) === null) reasons.push('invalid_mbr_id');

  if (row.last_contact_at !== null && row.last_contact_at !== undefined) {
    const parsed = parseInstant(row.last_contact_at);
    if (!parsed.ok) {
      reasons.push(
        parsed.reason === 'missing_timezone'
          ? 'last_contact_at_missing_timezone'
          : 'last_contact_at_unparseable',
      );
    } else if (parsed.instant.getTime() > now.getTime() + DAY_MS) {
      reasons.push('last_contact_at_in_future'); // it would win every merge
    }
  }

  const gaps = row.open_gaps;
  if (!Array.isArray(gaps) || !gaps.every((g) => typeof g === 'string')) {
    reasons.push('invalid_open_gaps');
  }
  if (!RISK_LEVELS.includes(row.risk_level as RiskLevel)) reasons.push('unknown_risk_level');
  if (hasUnstorableText(raw)) reasons.push('unstorable_text');
  return reasons;
}

/** Problems worth reporting that do not stop the row from being used. */
export function memberWarnings(raw: unknown, snapshotDate: string): string[] {
  const row = asRow(raw);
  const warnings: string[] = [];
  if (typeof asRow(row.contact_prefs).do_not_contact !== 'boolean') {
    warnings.push('do_not_contact_not_boolean');
  }
  const contact = parseInstant(row.last_contact_at);
  if (contact.ok && contact.instant.getTime() >= Date.parse(snapshotDate) + DAY_MS) {
    warnings.push('last_contact_after_snapshot');
  }
  return warnings;
}

/** Works on any row, including rejected ones: a bad date must not lose an opt-out. */
export function memberSuppression(raw: unknown): Suppression {
  const row = asRow(raw);
  const deceased = row.deceased_date;
  return {
    doNotContact: parseDoNotContact(asRow(row.contact_prefs).do_not_contact) === true,
    // Any value counts, even one that is not a valid date.
    deceased: deceased !== null && deceased !== undefined && deceased !== '',
  };
}

/** Maps a row that passed memberRejections. */
export function mapMember(raw: unknown, snapshotDate: string, contentHash: string): MemberVersion {
  const row = asRow(raw);
  const prefs = asRow(row.contact_prefs);
  const contact = parseInstant(row.last_contact_at);
  return {
    mbrId: row.mbr_id as string,
    snapshotDate,
    contentHash,
    firstName: text(row.first_name),
    lastName: text(row.last_name),
    sex: text(row.sex),
    birthYear: isValidDate(`${row.birth_year}-01-01`) ? Number(row.birth_year) : null,
    preferredLanguage: text(row.preferred_language),
    phone: text(row.phone),
    careManager: text(row.care_manager),
    riskLevel: row.risk_level as RiskLevel,
    openGaps: row.open_gaps as string[],
    lastContactAt: contact.ok ? contact.instant : null,
    lastContactOutcome: text(row.last_contact_outcome),
    contactPrefs: {
      phone: bool(prefs.phone),
      sms: bool(prefs.sms),
      doNotContact: parseDoNotContact(prefs.do_not_contact),
    },
  };
}

export function claimRejections(raw: unknown): string[] {
  const row = asRow(raw);
  const reasons: string[] = [];
  if (memberId(raw) === null) reasons.push('invalid_mbr_id');
  if (typeof row.code !== 'string' || row.code === '') reasons.push('missing_code');
  if (row.note !== 'closes_gap' && row.note !== 'informational') reasons.push('unknown_note');

  const { service_date: service, received_date: received } = row;
  if (!isValidDate(service)) reasons.push('invalid_service_date');
  if (!isValidDate(received)) reasons.push('invalid_received_date');
  if (isValidDate(service) && isValidDate(received) && received < service) {
    reasons.push('received_before_service');
  }
  if (hasUnstorableText(raw)) reasons.push('unstorable_text');
  return reasons;
}

/** Maps a row that passed claimRejections. */
export function mapClaim(raw: unknown): MappedClaim {
  const row = asRow(raw);
  return {
    mbrId: row.mbr_id as string,
    code: row.code as string,
    serviceDate: row.service_date as string,
    receivedDate: row.received_date as string,
    note: row.note as string,
  };
}
