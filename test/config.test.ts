import { expect, test } from 'vitest';
import { loadConfig } from '../src/config.js';

test('PORT defaults to 3000', () => {
  expect(loadConfig({ DATABASE_URL: 'postgres://x' }).PORT).toBe(3000);
});

test('a bad variable is named without revealing its value', () => {
  const load = () => loadConfig({ DATABASE_URL: 'postgres://x', PORT: 'hunter2' });
  expect(load).toThrow(/PORT/);
  expect(load).not.toThrow(/hunter2/);
});
