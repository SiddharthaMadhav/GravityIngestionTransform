-- IDs and hashes use COLLATE "C" (plain byte order), so Postgres sorts them the
-- same way the TypeScript rules do, whatever the server's locale.

CREATE TABLE ingest_runs (
  tenant_id         text NOT NULL REFERENCES tenants (tenant_id),
  run_id            uuid NOT NULL,
  trigger           text NOT NULL,
  started_at        timestamptz NOT NULL,
  finished_at       timestamptz,
  members_received  int NOT NULL DEFAULT 0,
  members_inserted  int NOT NULL DEFAULT 0,
  members_unchanged int NOT NULL DEFAULT 0,
  members_rejected  int NOT NULL DEFAULT 0,
  claims_received   int NOT NULL DEFAULT 0,
  claims_inserted   int NOT NULL DEFAULT 0,
  claims_updated    int NOT NULL DEFAULT 0,
  claims_unchanged  int NOT NULL DEFAULT 0,
  claims_rejected   int NOT NULL DEFAULT 0,
  golden_changed    int NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, run_id)
);
CREATE INDEX ingest_runs_latest ON ingest_runs (tenant_id, started_at DESC);

-- Every distinct version of a member ever received. Never updated or deleted.
CREATE TABLE member_versions (
  tenant_id       text NOT NULL REFERENCES tenants (tenant_id),
  source          text NOT NULL,
  mbr_id          text COLLATE "C" NOT NULL,
  snapshot_date   date NOT NULL,
  content_hash    text COLLATE "C" NOT NULL,
  last_contact_at timestamptz,
  warnings        text[] NOT NULL,
  raw             jsonb NOT NULL,
  first_run_id    uuid NOT NULL,
  PRIMARY KEY (tenant_id, source, mbr_id, snapshot_date, content_hash)
);
CREATE INDEX member_versions_by_member ON member_versions (tenant_id, mbr_id);

-- Sticky opt-outs and deaths. The app only ever inserts here. There is no foreign
-- key to a member: a rejected row can suppress someone we have no record for yet.
CREATE TABLE suppressions (
  tenant_id    text NOT NULL REFERENCES tenants (tenant_id),
  mbr_id       text COLLATE "C" NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('do_not_contact', 'deceased')),
  content_hash text COLLATE "C" NOT NULL, -- the row that first said so
  first_run_id uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, mbr_id, kind)
);

-- No foreign key to a member: a claim may arrive before the member does.
CREATE TABLE claims (
  tenant_id     text NOT NULL REFERENCES tenants (tenant_id),
  mbr_id        text COLLATE "C" NOT NULL,
  code          text NOT NULL,
  service_date  date NOT NULL,
  received_date date NOT NULL,
  note          text NOT NULL,
  content_hash  text COLLATE "C" NOT NULL,
  raw           jsonb NOT NULL,
  last_run_id   uuid NOT NULL,
  PRIMARY KEY (tenant_id, mbr_id, code, service_date)
);

CREATE TABLE rejected_rows (
  tenant_id    text NOT NULL REFERENCES tenants (tenant_id),
  source       text NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('member', 'claim')),
  content_hash text COLLATE "C" NOT NULL,
  reasons      text[] NOT NULL,
  warnings     text[] NOT NULL,
  raw          text NOT NULL, -- not jsonb, which refuses some bad characters
  first_run_id uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, source, kind, content_hash)
);

-- Derived from member_versions, suppressions and claims. Rebuild it in place, never
-- by truncating: member_ref is random and exists only here.
CREATE TABLE golden_members (
  tenant_id             text NOT NULL REFERENCES tenants (tenant_id),
  mbr_id                text COLLATE "C" NOT NULL,
  member_ref            uuid NOT NULL DEFAULT gen_random_uuid(),
  first_name            text,
  last_name             text,
  sex                   text,
  birth_year            int,
  preferred_language    text,
  care_manager_id       text COLLATE "C",
  care_manager_name     text,
  risk_level            text NOT NULL,
  risk_rank             smallint NOT NULL, -- 0 is the highest risk
  open_gaps             text[] NOT NULL,
  open_gap_count        int NOT NULL,
  last_contact_at       timestamptz,
  last_contact_outcome  text,
  contactable           boolean NOT NULL,
  contact_block_reasons text[] NOT NULL,
  phone                 text,
  phone_status          text NOT NULL,
  allowed_channels      text[] NOT NULL,
  warnings              text[] NOT NULL,
  winner_source         text NOT NULL,
  winner_snapshot_date  date NOT NULL,
  winner_content_hash   text NOT NULL,
  updated_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, mbr_id),
  UNIQUE (tenant_id, member_ref),
  -- Second line of defence: a blocked member can never carry a phone number.
  CHECK (contactable OR (phone IS NULL AND allowed_channels = '{}'))
);
CREATE INDEX golden_members_priority ON golden_members
  (tenant_id, care_manager_id, open_gap_count DESC, risk_rank, last_contact_at NULLS FIRST, mbr_id)
  WHERE contactable AND open_gap_count > 0;
