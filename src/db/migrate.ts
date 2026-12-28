import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type pg from 'pg';

// Resolves to the repo's migrations/ from both src/db and dist/db.
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));

// Arbitrary constant; every instance of this app must use the same one.
const MIGRATION_LOCK_ID = 727_001;

export async function listMigrations(dir = MIGRATIONS_DIR): Promise<string[]> {
  return (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
}

/** Applies pending migrations in filename order and returns the ones applied. */
export async function migrate(pool: pg.Pool, dir = MIGRATIONS_DIR): Promise<string[]> {
  const files = await listMigrations(dir);
  const client = await pool.connect();
  try {
    // Two instances starting together queue here; the second finds nothing to do.
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query<{ version: string }>('SELECT version FROM schema_migrations');
    const done = new Set(rows.map((r) => r.version));
    const pending = files.filter((f) => !done.has(f));

    for (const file of pending) {
      const sql = await readFile(path.join(dir, file), 'utf8');
      // On failure the connection is closed below, which rolls this back.
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
      await client.query('COMMIT');
    }
    return pending;
  } finally {
    // Close the connection instead of reusing it: that always frees the lock.
    client.release(true);
  }
}

/** True when the database is reachable and every migration file has been applied. */
export async function isReady(pool: pg.Pool, dir = MIGRATIONS_DIR): Promise<boolean> {
  const files = await listMigrations(dir);
  const { rows } = await pool.query<{ version: string }>('SELECT version FROM schema_migrations');
  const done = new Set(rows.map((r) => r.version));
  return files.every((f) => done.has(f));
}
