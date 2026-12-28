import { describe, expect, test } from 'vitest';
import {
  canonicalJson,
  careManagerId,
  contentHash,
  isValidDate,
  isValidMbrId,
  normalisePhone,
  parseInstant,
} from '../../src/domain/normalise.js';

test.each([
  ['SYN-M-000123', true],
  ['SYN-M-00012', false],
  ['SYN-M-0001234', false],
  ['syn-m-000123', false],
  [' SYN-M-000123', false],
  ['SYN-M-000123\n', false],
  [123, false],
  [undefined, false],
])('isValidMbrId(%j) is %s', (value, expected) => {
  expect(isValidMbrId(value)).toBe(expected);
});

test.each([
  ['2026-12-21', true],
  ['2028-02-29', true],
  ['2026-02-29', false],
  ['2026-13-01', false],
  ['2026-00-10', false],
  ['2026-1-1', false],
  ['2026-12-21T00:00:00Z', false],
  [null, false],
])('isValidDate(%j) is %s', (value, expected) => {
  expect(isValidDate(value)).toBe(expected);
});

describe('parseInstant', () => {
  test('converts an offset to UTC', () => {
    const r = parseInstant('2026-11-08T10:36:00-06:00');
    expect(r.ok && r.instant.toISOString()).toBe('2026-11-08T16:36:00.000Z');
  });

  test.each(['2026-11-08T10:36:00', '2026-11-08T10:36:00.123'])('%s has no timezone', (v) => {
    expect(parseInstant(v)).toEqual({ ok: false, reason: 'missing_timezone' });
  });

  test.each([
    '',
    'yesterday',
    '2026-02-30T10:00:00Z',
    '2026-11-08T25:00:00Z',
    '2026-11-08',
    1767000000,
    {},
  ])('%j is unparseable', (v) => {
    expect(parseInstant(v)).toEqual({ ok: false, reason: 'unparseable' });
  });
});

test.each([
  ['(303) 555-0101', '+13035550101'],
  ['303-555-0101', '+13035550101'],
  ['+1 303.555.0101', '+13035550101'],
  // The five unusable values in the supplied files:
  ['(303) 555-01', null],
  ['5550100', null],
  ['000-000-0000', null],
  ['N/A', null],
  ['', null],
  [null, null],
])('normalisePhone(%j) is %j', (value, expected) => {
  expect(normalisePhone(value)).toBe(expected);
});

test('careManagerId is the same for both encodings of ö', () => {
  expect(careManagerId('Engstr\u00f6m K.')).toBe('engstrom-k');
  expect(careManagerId('Engstro\u0308m K.')).toBe('engstrom-k');
});

test('careManagerId is null for a missing or empty name', () => {
  expect(careManagerId(null)).toBeNull();
  expect(careManagerId(' . ')).toBeNull();
});

test('the hash ignores key order at every level, but not array order or values', () => {
  const a = { x: 1, y: { b: [1, 2], a: null } };
  expect(canonicalJson(a)).toBe('{"x":1,"y":{"a":null,"b":[1,2]}}');
  expect(contentHash({ y: { a: null, b: [1, 2] }, x: 1 })).toBe(contentHash(a));
  expect(contentHash({ y: { a: null, b: [2, 1] }, x: 1 })).not.toBe(contentHash(a));
  expect(contentHash({ ...a, x: '1' })).not.toBe(contentHash(a));
});
