-- One row for every member returned by any endpoint. It holds the opaque member_ref,
-- never mbr_id. No foreign key to api_keys: rows must outlive a retired key.
CREATE TABLE access_audit (
  tenant_id  text NOT NULL REFERENCES tenants (tenant_id),
  audit_id   bigint GENERATED ALWAYS AS IDENTITY,
  at         timestamptz NOT NULL DEFAULT now(),
  key_id     uuid NOT NULL,
  member_ref uuid NOT NULL,
  action     text NOT NULL,
  request_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, audit_id)
);
CREATE INDEX access_audit_by_member ON access_audit (tenant_id, member_ref, at);

-- For searching by care manager and for the care manager list. The priority index
-- covers only members who are on a worklist.
CREATE INDEX golden_members_by_care_manager ON golden_members (tenant_id, care_manager_id, mbr_id);
