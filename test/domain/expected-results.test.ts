// Runs the domain rules over the supplied files and checks the results that were
// calculated before the build. If one fails, investigate; do not edit the numbers.
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { contactability } from '../../src/domain/contactability.js';
import { effectiveGaps } from '../../src/domain/gaps.js';
import { careManagerId, parseInstant } from '../../src/domain/normalise.js';
import { rankWorklist } from '../../src/domain/priority.js';
import type { RiskLevel } from '../../src/domain/types.js';

const load = (file: string) =>
  JSON.parse(readFileSync(new URL(`../../data/${file}`, import.meta.url), 'utf8'));

function parseContact(value: unknown): Date | null {
  if (value === null) return null;
  const r = parseInstant(value);
  if (!r.ok) throw new Error(`unexpected timestamp: ${r.reason}`);
  return r.instant;
}

const claims: any[] = load('recent_claims.json').data;

function toCandidate(row: any, snapshotDate: string) {
  const prefs = row.contact_prefs;
  const contact = contactability(
    {
      phone: row.phone,
      lastContactOutcome: row.last_contact_outcome,
      contactPrefs: { phone: prefs.phone, sms: prefs.sms, doNotContact: prefs.do_not_contact },
    },
    { doNotContact: prefs.do_not_contact, deceased: row.deceased_date !== null },
  );
  const ownClaims = claims
    .filter((c) => c.mbr_id === row.mbr_id)
    .map((c) => ({ code: c.code, serviceDate: c.service_date, note: c.note }));
  return {
    mbrId: row.mbr_id as string,
    careManagerId: careManagerId(row.care_manager),
    contactable: contact.contactable,
    phoneStatus: contact.phone_status,
    riskLevel: row.risk_level as RiskLevel,
    lastContactAt: parseContact(row.last_contact_at),
    openGaps: effectiveGaps(row.open_gaps, snapshotDate, ownClaims),
  };
}

const members = [1, 2, 3].flatMap((n) => {
  const page = load(`members_page_${n}.json`);
  return (page.data as any[]).map((row) => toCandidate(row, page.snapshot_date));
});

test('member, consent and gap totals', () => {
  expect(members).toHaveLength(112);
  expect(members.filter((m) => !m.contactable)).toHaveLength(8);
  const open = members.flatMap((m) => m.openGaps);
  expect(open.filter((g) => g === 'CBP')).toHaveLength(96);
  expect(open.filter((g) => g === 'BCS-E')).toHaveLength(25);
});

test('members changed by a closing claim', () => {
  const gapsOf = (id: string) => members.find((m) => m.mbrId === id)?.openGaps;
  expect(gapsOf('SYN-M-545511')).toEqual([]);
  expect(gapsOf('SYN-M-762443')).toEqual([]);
  expect(gapsOf('SYN-M-603099')).toEqual([]);
  expect(gapsOf('SYN-M-055671')).toEqual(['BCS-E']);
});

test('the five unusable phones', () => {
  const invalid = members.filter((m) => m.phoneStatus === 'invalid').map((m) => m.mbrId);
  expect(invalid.sort()).toEqual([
    'SYN-M-461669',
    'SYN-M-539863',
    'SYN-M-782887',
    'SYN-M-785221',
    'SYN-M-841450',
  ]);
});

test.each([
  ['alvarez-r', 17, ['SYN-M-864289', 'SYN-M-160053', 'SYN-M-044604']],
  ['brooks-t', 20, ['SYN-M-381712', 'SYN-M-225340', 'SYN-M-028424']],
  ['engstrom-k', 16, ['SYN-M-177150', 'SYN-M-422610', 'SYN-M-656460']],
  ['gomez-l', 18, ['SYN-M-989005', 'SYN-M-216327', 'SYN-M-091947']],
  ['huang-j', 14, ['SYN-M-116515', 'SYN-M-373635', 'SYN-M-342879']],
  ['jackson-d', 16, ['SYN-M-542664', 'SYN-M-134449', 'SYN-M-996545']],
])('priority list for %s', (id, count, firstThree) => {
  const list = rankWorklist(members, id);
  expect(list).toHaveLength(count);
  expect(list.slice(0, 3).map((m) => m.mbrId)).toEqual(firstThree);
});
