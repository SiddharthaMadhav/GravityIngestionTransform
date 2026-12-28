import type pg from 'pg';

export async function ensureTenant(tenantId: string, pool: pg.Pool, name: string): Promise<void> {
  await pool.query(
    'INSERT INTO tenants (tenant_id, name) VALUES ($1, $2) ON CONFLICT (tenant_id) DO NOTHING',
    [tenantId, name],
  );
}
