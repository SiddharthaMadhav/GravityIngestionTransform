import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { listMigrations, migrate } from '../src/db/migrate.js';
import { buildApp } from '../src/http/app.js';
import { createLogger } from '../src/logger.js';
import { captureLogs, createTestDatabase } from './helpers.js';

let db: Awaited<ReturnType<typeof createTestDatabase>>;
beforeEach(async () => {
  db = await createTestDatabase();
});
afterEach(() => db.drop());

test('applies every migration once; a second run does nothing', async () => {
  expect(await migrate(db.pool)).toEqual(await listMigrations());
  expect(await migrate(db.pool)).toEqual([]);
});

test('instances starting together apply each migration exactly once', async () => {
  const results = await Promise.all([migrate(db.pool), migrate(db.pool), migrate(db.pool)]);
  expect(results.flat().sort()).toEqual(await listMigrations());
});

test('a failing migration rolls back fully and is not recorded', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'migrations-'));
  try {
    await writeFile(path.join(dir, '001_ok.sql'), 'CREATE TABLE kept (id int);');
    await writeFile(path.join(dir, '002_bad.sql'), 'CREATE TABLE half (id int); SELECT nope;');
    await expect(migrate(db.pool, dir)).rejects.toThrow();

    const { rows } = await db.pool.query(
      "SELECT to_regclass('kept') AS kept, to_regclass('half') AS half, array(SELECT version FROM schema_migrations) AS versions",
    );
    expect(rows[0]).toEqual({ kept: 'kept', half: null, versions: ['001_ok.sql'] });
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('readyz is 503 until migrations are applied, then 200', async () => {
  const app = buildApp({ pool: db.pool, logger: createLogger(captureLogs().stream) });
  expect((await app.inject('/readyz')).statusCode).toBe(503);
  await migrate(db.pool);
  expect((await app.inject('/readyz')).statusCode).toBe(200);
  await app.close();
});
