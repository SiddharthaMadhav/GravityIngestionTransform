import { createHash } from 'node:crypto';
import type pg from 'pg';
import { withTransaction } from './pool.js';

export type Role = 'agent' | 'admin';

export interface Auth {
  tenantId: string;
  keyId: string;
  role: Role;
}

// A plain SHA-256 is enough because keys are long and random. Slow password hashes
// protect short, guessable secrets, which config.ts does not allow.
const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');

// The functions in this file are the only ones without a tenantId argument: the key is
// what tells us the tenant.

/** Makes the stored keys match the configured ones, so changing a key retires the old one. */
export async function syncApiKeys(
  pool: pg.Pool,
  keys: readonly { tenantId: string; role: Role; key: string }[],
): Promise<void> {
  const rows = JSON.stringify(
    keys.map((k) => ({ tenant_id: k.tenantId, role: k.role, hash: hashKey(k.key) })),
  );
  const input = `jsonb_to_recordset($1::jsonb) AS r(tenant_id text, role text, hash text)`;
  await withTransaction(pool, async (client) => {
    await client.query(
      `DELETE FROM api_keys k WHERE NOT EXISTS (
         SELECT 1 FROM ${input}
         WHERE r.tenant_id = k.tenant_id AND r.role = k.role AND decode(r.hash, 'hex') = k.key_hash)`,
      [rows],
    );
    await client.query(
      `INSERT INTO api_keys (tenant_id, role, key_hash)
       SELECT r.tenant_id, r.role, decode(r.hash, 'hex') FROM ${input}
       ON CONFLICT (key_hash) DO NOTHING`,
      [rows],
    );
  });
}

/** For admin page sessions, which hold a key ID. Null once the key is retired. */
export async function findAdminById(pool: pg.Pool, keyId: string): Promise<Auth | null> {
  const { rows } = await pool.query<Auth>(
    `SELECT tenant_id AS "tenantId", key_id AS "keyId", role
     FROM api_keys WHERE key_id = $1 AND role = 'admin'`,
    [keyId],
  );
  return rows[0] ?? null;
}

export async function findKey(pool: pg.Pool, key: string): Promise<Auth | null> {
  const { rows } = await pool.query<Auth>(
    `SELECT tenant_id AS "tenantId", key_id AS "keyId", role
     FROM api_keys WHERE key_hash = decode($1, 'hex')`,
    [hashKey(key)],
  );
  return rows[0] ?? null;
}
