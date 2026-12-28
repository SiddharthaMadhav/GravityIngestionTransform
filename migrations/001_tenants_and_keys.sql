CREATE TABLE tenants (
  tenant_id  text PRIMARY KEY,
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Only the SHA-256 of a key is stored. The unique index on key_hash is the one
-- index that does not start with tenant_id: the key is what tells us the tenant.
CREATE TABLE api_keys (
  tenant_id  text NOT NULL REFERENCES tenants (tenant_id),
  key_id     uuid NOT NULL DEFAULT gen_random_uuid(),
  key_hash   bytea NOT NULL UNIQUE CHECK (length(key_hash) = 32),
  role       text NOT NULL CHECK (role IN ('agent', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key_id)
);
