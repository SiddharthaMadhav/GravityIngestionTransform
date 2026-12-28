import { expect, test } from 'vitest';
import { loadConfig } from '../src/config.js';

test('PORT defaults to 3000', () => {
  expect(loadConfig({ DATABASE_URL: 'postgres://x' }).PORT).toBe(3000);
});

test('v1 ingest is on unless it is switched off', () => {
  expect(loadConfig({ DATABASE_URL: 'postgres://x' }).INGEST_V1_ENABLED).toBe(true);
  expect(loadConfig({ DATABASE_URL: 'postgres://x', INGEST_V1_ENABLED: 'false' }).INGEST_V1_ENABLED).toBe(false);
});

test('a bad variable is named without revealing its value', () => {
  const load = () => loadConfig({ DATABASE_URL: 'postgres://x', PORT: 'hunter2' });
  expect(load).toThrow(/PORT/);
  expect(load).not.toThrow(/hunter2/);
});
