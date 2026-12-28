import { expect, test } from 'vitest';
import { rankWorklist, type PriorityCandidate } from '../../src/domain/priority.js';

function candidate(mbrId: string, over: Partial<PriorityCandidate> = {}): PriorityCandidate {
  return {
    mbrId,
    careManagerId: 'alvarez-r',
    contactable: true,
    openGaps: ['CBP'],
    riskLevel: 'Moderate',
    lastContactAt: new Date('2026-10-01T00:00:00Z'),
    ...over,
  };
}

const order = (members: PriorityCandidate[]) =>
  rankWorklist(members, 'alvarez-r').map((m) => m.mbrId);

test('1: more open gaps first, even against higher risk', () => {
  expect(
    order([
      candidate('a', { riskLevel: 'Very High' }),
      candidate('b', { openGaps: ['CBP', 'BCS-E'], riskLevel: 'Low' }),
    ]),
  ).toEqual(['b', 'a']);
});

test('2: then risk level, even against a longer wait', () => {
  expect(
    order([
      candidate('low', { riskLevel: 'Low', lastContactAt: null }),
      candidate('moderate'),
      candidate('very-high', { riskLevel: 'Very High' }),
      candidate('high', { riskLevel: 'High' }),
    ]),
  ).toEqual(['very-high', 'high', 'moderate', 'low']);
});

test('3: then longest since last contact, never contacted first', () => {
  expect(
    order([
      candidate('recent', { lastContactAt: new Date('2026-12-01T00:00:00Z') }),
      candidate('old', { lastContactAt: new Date('2026-06-01T00:00:00Z') }),
      candidate('never', { lastContactAt: null }),
    ]),
  ).toEqual(['never', 'old', 'recent']);
});

test('4: then mbr_id, for a stable order', () => {
  expect(order([candidate('c'), candidate('a'), candidate('b')])).toEqual(['a', 'b', 'c']);
  const never = { lastContactAt: null };
  expect(order([candidate('b', never), candidate('a', never)])).toEqual(['a', 'b']);
});

test('leaves out blocked members, closed gaps and other care managers', () => {
  expect(
    order([
      candidate('blocked', { contactable: false }),
      candidate('no-gaps', { openGaps: [] }),
      candidate('other', { careManagerId: 'brooks-t' }),
      candidate('unassigned', { careManagerId: null }),
      candidate('kept'),
    ]),
  ).toEqual(['kept']);
});

test('returns a rank and a readable reason', () => {
  const ranked = rankWorklist(
    [
      candidate('a', { lastContactAt: null }),
      candidate('b', { openGaps: ['CBP', 'BCS-E'], riskLevel: 'Very High' }),
    ],
    'alvarez-r',
  );
  expect(ranked.map((m) => [m.rank, m.priorityReason])).toEqual([
    [1, '2 open gaps (CBP, BCS-E); Very High risk; last contacted 2026-10-01'],
    [2, '1 open gap (CBP); Moderate risk; never contacted'],
  ]);
});
