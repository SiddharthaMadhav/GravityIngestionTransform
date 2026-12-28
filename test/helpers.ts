import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import pg from 'pg';

const ADMIN_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://harborview:harborview@localhost:5433/harborview';

/** Creates an empty database on a real Postgres, so test files never share state. */
export async function createTestDatabase() {
  const name = `test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);

  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString() });
  // DROP ... FORCE ends any leftover connections; that is expected here.
  pool.on('error', () => {});

  return {
    pool,
    async drop() {
      await pool.end();
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}

export function captureLogs() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      lines.push(String(chunk));
      done();
    },
  });
  const text = () => lines.join('');
  return {
    stream,
    text,
    /** Without random IDs and times, whose digits can look like part of a phone number. */
    textWithoutIds: () =>
      text()
        .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '<uuid>')
        .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<time>'),
  };
}
