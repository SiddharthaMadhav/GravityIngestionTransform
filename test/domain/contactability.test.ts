import { describe, expect, test } from 'vitest';
import { combineSuppressions, contactability } from '../../src/domain/contactability.js';
import type { ContactPrefs } from '../../src/domain/types.js';
import { NOT_SUPPRESSED, version } from './fixtures.js';

const withPrefs = (over: Partial<ContactPrefs>) =>
  version({ contactPrefs: { phone: true, sms: true, doNotContact: false, ...over } });
const optOut = { doNotContact: true, deceased: false };
const deceased = { doNotContact: false, deceased: true };

test('a member with consent and a good phone is contactable', () => {
  expect(contactability(version(), NOT_SUPPRESSED)).toEqual({
    contactable: true,
    contact_block_reasons: [],
    phone: '+13035550101',
    phone_status: 'ok',
    allowed_channels: ['phone', 'sms'],
  });
});

describe('blocked, so no phone and no channels are returned', () => {
  test.each([
    ['opt-out from another version, winner says false', version(), optOut, ['do_not_contact']],
    ['opt-out in the winner itself', withPrefs({ doNotContact: true }), NOT_SUPPRESSED, ['do_not_contact']],
    ['deceased', version(), deceased, ['deceased']],
    ['consent unknown', withPrefs({ doNotContact: null }), NOT_SUPPRESSED, ['consent_unknown']],
    ['both channels refused', withPrefs({ phone: false, sms: false }), NOT_SUPPRESSED, ['no_permitted_channel']],
    [
      'several reasons at once',
      withPrefs({ phone: false, sms: false }),
      { doNotContact: true, deceased: true },
      ['do_not_contact', 'deceased', 'no_permitted_channel'],
    ],
  ])('%s', (_name, winner, suppression, reasons) => {
    expect(contactability(winner, suppression)).toMatchObject({
      contactable: false,
      contact_block_reasons: reasons,
      phone: null,
      allowed_channels: [],
    });
  });
});

test('an unusable phone does not block the member, but gives nothing to dial', () => {
  expect(contactability(version({ phone: 'N/A' }), NOT_SUPPRESSED)).toEqual({
    contactable: true,
    contact_block_reasons: [],
    phone: null,
    phone_status: 'invalid',
    allowed_channels: [],
  });
});

test('a wrong_number outcome marks the phone suspect but still returns it', () => {
  const winner = version({ lastContactOutcome: 'wrong_number' });
  expect(contactability(winner, NOT_SUPPRESSED)).toMatchObject({
    contactable: true,
    phone: '+13035550101',
    phone_status: 'suspect',
    allowed_channels: ['phone', 'sms'],
  });
});

test('only an explicitly permitted channel is returned', () => {
  expect(contactability(withPrefs({ phone: null }), NOT_SUPPRESSED).allowed_channels).toEqual(['sms']);
});

test('suppression is sticky in either order', () => {
  expect(combineSuppressions([optOut, NOT_SUPPRESSED])).toEqual(optOut);
  expect(combineSuppressions([NOT_SUPPRESSED, optOut])).toEqual(optOut);
  expect(combineSuppressions([deceased, NOT_SUPPRESSED, optOut])).toEqual({
    doNotContact: true,
    deceased: true,
  });
  expect(combineSuppressions([])).toEqual(NOT_SUPPRESSED);
});
