import { expect, test } from 'vitest';
import { pickWinner } from '../../src/domain/merge.js';
import { parseInstant } from '../../src/domain/normalise.js';
import type { MemberVersion } from '../../src/domain/types.js';
import { version } from './fixtures.js';

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) =>
    permutations(items.filter((_, j) => j !== i)).map((rest) => [item, ...rest]),
  );
}

/** Checks the winner is the same for every arrival order. */
function expectWinner(versions: MemberVersion[], winner: MemberVersion) {
  for (const order of permutations(versions)) {
    expect(pickWinner(order as [MemberVersion, ...MemberVersion[]])).toBe(winner);
  }
}

function at(timestamp: string): Date {
  const r = parseInstant(timestamp);
  if (!r.ok) throw new Error('bad fixture');
  return r.instant;
}

test('newest instant wins where comparing the strings would pick the other one', () => {
  const older = '2026-11-08T23:30:00Z';
  const newer = '2026-11-08T19:00:00-06:00'; // 01:00Z on the 9th
  expect(older > newer).toBe(true); // the trap
  const winner = version({ lastContactAt: at(newer) });
  expectWinner([version({ lastContactAt: at(older) }), winner], winner);
});

test('the winner does not depend on arrival order', () => {
  const winner = version({ lastContactAt: at('2026-12-01T08:00:00-05:00') });
  expectWinner(
    [
      version({ lastContactAt: null, snapshotDate: '2026-12-28' }),
      version({ lastContactAt: at('2026-12-01T12:59:59Z') }),
      winner,
      version({ lastContactAt: at('2026-09-01T00:00:00Z') }),
    ],
    winner,
  );
});

test('a null last_contact_at loses even with a later snapshot', () => {
  const winner = version({ snapshotDate: '2026-01-01' });
  expectWinner([version({ lastContactAt: null, snapshotDate: '2026-12-28' }), winner], winner);
});

test('first tiebreak: later snapshot_date, for equal instants written differently', () => {
  const winner = version({
    lastContactAt: at('2026-10-01T07:00:00-05:00'),
    snapshotDate: '2026-12-22',
    contentHash: '00',
  });
  const loser = version({ lastContactAt: at('2026-10-01T12:00:00Z'), contentHash: 'ff' });
  expectWinner([loser, winner], winner);
});

test('second tiebreak: higher content hash, including when both timestamps are null', () => {
  const winner = version({ lastContactAt: null, contentHash: 'b0' });
  expectWinner([version({ lastContactAt: null, contentHash: 'a9' }), winner], winner);
});
