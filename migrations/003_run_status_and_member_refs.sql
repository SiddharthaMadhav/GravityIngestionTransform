-- A run is recorded before its data transaction starts and closed after it ends, so
-- a failed ingest leaves a trace. Runs stored before this change all succeeded.
ALTER TABLE ingest_runs
  ADD COLUMN status text NOT NULL DEFAULT 'succeeded'
    CHECK (status IN ('running', 'succeeded', 'failed')),
  ADD COLUMN error_code text;
ALTER TABLE ingest_runs ALTER COLUMN status DROP DEFAULT;

-- The public ID of each member. Kept apart from golden_members so that table can be
-- emptied and rebuilt without breaking any saved link.
CREATE TABLE member_refs (
  tenant_id  text NOT NULL REFERENCES tenants (tenant_id),
  mbr_id     text COLLATE "C" NOT NULL,
  member_ref uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY (tenant_id, mbr_id),
  UNIQUE (tenant_id, member_ref)
);
INSERT INTO member_refs (tenant_id, mbr_id, member_ref)
  SELECT tenant_id, mbr_id, member_ref FROM golden_members;
ALTER TABLE golden_members DROP COLUMN member_ref;
