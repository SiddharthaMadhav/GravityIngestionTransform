-- Additive: every existing row is a v1 row, and the default says so.
ALTER TABLE member_versions
  ADD COLUMN schema_version    text NOT NULL DEFAULT '1',
  ADD COLUMN source_updated_at timestamptz, -- v2 only: when Atlasyn last changed the record
  ADD COLUMN exported_at       timestamptz, -- v2 only: snapshot_date keeps just the day, and the merge needs the time
  ADD CONSTRAINT member_versions_v2_times CHECK (
    schema_version = '1' OR (source_updated_at IS NOT NULL AND exported_at IS NOT NULL));
