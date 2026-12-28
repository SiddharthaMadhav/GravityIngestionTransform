import { expect, test } from 'vitest';
import { effectiveGaps } from '../../src/domain/gaps.js';
import type { Claim } from '../../src/domain/types.js';
import { claim } from './fixtures.js';

const gaps = (claims: Claim[], snapshot = '2026-12-21') =>
  effectiveGaps(['CBP', 'BCS-E'], snapshot, claims);

test('a closing claim removes only its own gap', () => {
  expect(gaps([claim()])).toEqual(['BCS-E']);
});

test('no claims, informational claims and other codes close nothing', () => {
  expect(gaps([])).toEqual(['CBP', 'BCS-E']);
  expect(gaps([claim({ note: 'informational' })])).toEqual(['CBP', 'BCS-E']);
  expect(gaps([claim({ code: 'FLU' })])).toEqual(['CBP', 'BCS-E']);
});

test('the service date must be in the same calendar year as the snapshot', () => {
  expect(gaps([claim({ serviceDate: '2026-01-01' })])).toEqual(['BCS-E']);
  expect(gaps([claim({ serviceDate: '2025-12-31' })])).toEqual(['CBP', 'BCS-E']);
  expect(gaps([claim({ serviceDate: '2026-12-31' })], '2027-01-04')).toEqual(['CBP', 'BCS-E']);
});

test('a repeated gap code counts once', () => {
  expect(effectiveGaps(['CBP', 'CBP'], '2026-12-21', [])).toEqual(['CBP']);
});
