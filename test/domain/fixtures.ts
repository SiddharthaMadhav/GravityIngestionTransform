import type { Claim, MemberVersion, Suppression } from '../../src/domain/types.js';

export const NOT_SUPPRESSED: Suppression = { doNotContact: false, deceased: false };

export function version(over: Partial<MemberVersion> = {}): MemberVersion {
  return {
    schemaVersion: '1',
    sourceUpdatedAt: null,
    exportedAt: null,
    mbrId: 'SYN-M-000001',
    snapshotDate: '2026-12-21',
    contentHash: 'aa',
    firstName: 'Test',
    lastName: 'Member',
    sex: 'F',
    birthYear: 1960,
    preferredLanguage: 'en',
    phone: '(303) 555-0101',
    careManager: 'Alvarez R.',
    riskLevel: 'Moderate',
    openGaps: ['CBP'],
    lastContactAt: new Date('2026-10-01T12:00:00Z'),
    lastContactOutcome: 'voicemail',
    contactPrefs: { phone: true, sms: true, doNotContact: false },
    ...over,
  };
}

export function claim(over: Partial<Claim> = {}): Claim {
  return { code: 'CBP', serviceDate: '2026-12-23', note: 'closes_gap', ...over };
}
