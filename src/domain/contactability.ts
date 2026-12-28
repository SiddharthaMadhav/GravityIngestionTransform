import { normalisePhone } from './normalise.js';
import type { MemberVersion, Suppression } from './types.js';

export type BlockReason = 'do_not_contact' | 'deceased' | 'consent_unknown' | 'no_permitted_channel';
export type PhoneStatus = 'ok' | 'invalid' | 'suspect';
export type Channel = 'phone' | 'sms';

export interface Contactability {
  contactable: boolean;
  contact_block_reasons: BlockReason[];
  phone: string | null;
  phone_status: PhoneStatus;
  allowed_channels: Channel[];
}

const OPT_OUT_TEXT = new Set(['true', 'yes', 'y', '1']);

/**
 * Reads a do_not_contact value: true = opted out, false = not opted out, null =
 * unknown. Loose values are accepted only in the direction that blocks contact,
 * so "yes" is an opt-out but "false" as text is not consent.
 */
export function parseDoNotContact(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (value === 1) return true;
  if (typeof value === 'string' && OPT_OUT_TEXT.has(value.trim().toLowerCase())) return true;
  return null;
}

/**
 * The only place that decides whether a member may be contacted. Every route
 * must use it. `suppression` covers every version seen, not just the winner.
 */
export function contactability(
  winner: Pick<MemberVersion, 'phone' | 'lastContactOutcome' | 'contactPrefs'>,
  suppression: Suppression,
): Contactability {
  const prefs = winner.contactPrefs;
  // Only an explicit true permits a channel.
  const permitted: Channel[] = [];
  if (prefs.phone === true) permitted.push('phone');
  if (prefs.sms === true) permitted.push('sms');

  const reasons: BlockReason[] = [];
  if (suppression.doNotContact || prefs.doNotContact === true) reasons.push('do_not_contact');
  if (suppression.deceased) reasons.push('deceased');
  if (prefs.doNotContact === null) reasons.push('consent_unknown');
  if (permitted.length === 0) reasons.push('no_permitted_channel');

  const phone = normalisePhone(winner.phone);
  const contactable = reasons.length === 0;
  return {
    contactable,
    contact_block_reasons: reasons,
    phone: contactable ? phone : null,
    phone_status:
      phone === null ? 'invalid' : winner.lastContactOutcome === 'wrong_number' ? 'suspect' : 'ok',
    // A bad number does not block the member, but there is nothing to dial or text.
    allowed_channels: contactable && phone !== null ? permitted : [],
  };
}
