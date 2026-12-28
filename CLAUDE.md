# Harborview golden-record service

Backend only, no front-end polish. All data is synthetic, but treat it as real PHI.

## Goal

Ingest member exports and recent claims from Atlasyn Health, merge them into one golden record per member, and serve those records to care-management agents, including a prioritised list for each care manager.

Context: MSSP ACO, two quality measures: BCS-E (breast cancer screening) and CBP (blood-pressure control). An "open gap" is a measure the member has not met yet. A second ACO tenant will exist.

## How to work

- Build in the milestone order below. Keep the app deployable after every milestone.
- At the end of each milestone: run tests, then stop and give me a short summary and a suggested commit message. I review, commit and push.
- Prefer simple code I can explain on video. No ORM, no message broker, no microservices, no features outside this file.
- Never commit secrets. The repo is public. Keep `.env` in `.gitignore` and maintain `.env.example`.
- If something here conflicts with the data or the brief, tell me rather than guessing.

## Stack

- Node.js 22, TypeScript (strict), Fastify
- PostgreSQL through `pg`, with plain SQL migrations run at startup under an advisory lock
- `zod` for validation, `pino` for logs, `vitest` for tests
- Multi-stage Dockerfile, non-root user, listens on `0.0.0.0:$PORT`
- Hosted on Railway (app + Postgres)

Environment: `DATABASE_URL`, `PORT`, `HARBORVIEW_AGENT_KEY`, `HARBORVIEW_ADMIN_KEY`, `TENANT2_AGENT_KEY`, `SEED_ON_START`, `INGEST_V1_ENABLED` (default true)

## Layout

```
data/            the supplied files, unmodified
migrations/      SQL
src/domain/      pure functions: normalise, merge, gaps, contactability, priority
src/db/          queries; every function takes tenantId as its first argument
src/ingest/      parse, validate, store, recompute
src/http/        routes, auth, errors
src/server.ts
test/
smoke.sh         checks a running service
```

`src/domain` must not import from db or http. Each source schema has one mapper, `src/ingest/atlasyn-v1.ts` and `src/ingest/atlasyn-v2.ts`, chosen by `schema_version`. Both produce the same internal record.

## Source data

Files: `members_page_1.json` to `members_page_3.json`, `members_v2_overlap.json` (schema in `schema_v2.md`), `recent_claims.json`, `metadata.json`.

Member page: `snapshot_date`, `page`, `page_size`, `total_pages`, `next_page`, `data[]`.

Member fields: `mbr_id`, `first_name`, `last_name`, `sex`, `birth_year`, `preferred_language`, `phone`, `care_manager`, `risk_level` (Low, Moderate, High, Very High), `open_gaps[]`, `last_contact_at`, `last_contact_outcome` (voicemail, no_answer, wrong_number, reached, null), `contact_prefs {phone, sms, do_not_contact}`, `deceased_date`.

v2 page: `schema_version: "2"`, `exported_at`, `members[]`. `snapshot_date` is the UTC date of `exported_at`. `risk_tier` 4/3/2/1 is Very High/High/Moderate/Low. `language` English/Spanish/Haitian Creole is en/es/ht, otherwise null plus a warning. v1 is deprecated on 2026-12-28; `INGEST_V1_ENABLED=false` stops new v1 pages and must not affect stored v1 data.

Claim fields: `mbr_id`, `code`, `service_date`, `received_date`, `note` (`closes_gap` or `informational`). There is NO claim ID and no status field.

Source API facts from `metadata.json`: bearer token, page size 50, 5 requests/second, HTTP 429 with `Retry-After`. The URL is fictional, so we ingest the files and do not build a live client.

### Data issues found (put these in the README)

- 112 members (50 + 50 + 12), 112 unique IDs, no duplicates. Merge conflicts must be tested with our own fixtures.
- 8 claims, all matching a member. 4 are CBP `closes_gap`; 4 are informational (FLU, A1C-LAB x2, AWV).
- Claims have no ID, so we use a natural key.
- The 4 gap-closing claims have service dates after the 2026-12-21 snapshot, so the export still shows those gaps open.
- 8 members have `do_not_contact: true`; 6 of them still have `phone` or `sms` set to true.
- 19 have null `last_contact_at`. 23 use -05:00 or -06:00 offsets.
- 2 have `last_contact_at` after the snapshot date: SYN-M-751865 and SYN-M-756003. Keep them, add a warning.
- 5 unusable phones: SYN-M-539863 `(303) 555-01`, SYN-M-841450 `5550100`, SYN-M-785221 `000-000-0000`, SYN-M-782887 `N/A`, SYN-M-461669 empty.
- 19 have a last outcome of `wrong_number`.
- 32 phone numbers are shared by more than one member, and 4 pairs of members share a full name. Neither is evidence of the same person.
- No deceased members in the v1 files, so that rule is covered by fixtures.
- v2: 8 rows, 7 members (SYN-M-372299 twice, identical). 5 are also in v1, and all 5 have a different name and phone there. SYN-M-900101 and SYN-M-900102 are new. SYN-M-106156 is stale.

## Rules

### Identity
- Key is `(tenant_id, mbr_id)`. Never match on name, phone or birth year.
- `mbr_id` must match `^SYN-M-\d{6}$`, otherwise reject the row.

### Merge (stakeholder decision: Daniel Thorne)
- v1 against v1: the version with the newest `last_contact_at` wins as a whole record, compared as a UTC instant. Arrival order never matters. Never compare timestamp strings.
- Null `last_contact_at` sorts oldest.
- Tiebreak, in order: later `snapshot_date`, then higher content hash. This is our choice; document it.
- v2 against v2: newest `source_updated_at`, then `exported_at`, then content hash.
- v2 against v1: v2 wins only if the UTC date of its `source_updated_at` is after the member's latest v1 `snapshot_date`. Otherwise it is a replay and v1 stays. Do not use `last_contact_at` here. With no v1 version, v2 is used.
- When v2 wins, take sex, birth year and phone/sms preferences from the winning v1 version. If v2 `last_contact` is null, keep v1's last contact time and outcome together. With no v1 version, sex and birth year are null, and `opted_in` allows phone but not SMS. Derive this during recompute.
- A name that differs between v1 and v2 is a `name_mismatch` warning, counted in status. Never log the names or IDs. Daniel Thorne confirmed that Atlasyn does not reuse IDs and that names in these test exports are inconsistent, so matching stays on ID only.
- Store every distinct version and pick the winner from all stored versions, so results do not depend on ingest order.
- Record which version won, for lineage.

### Suppression (rule owner: Nadia Thorne, compliance)
- Opt-out and deceased are sticky. Once any version opts out (see the parsing rule below) or has a `deceased_date`, no later or newer record clears it.
- This also applies when the version carrying the opt-out is OLDER and loses the merge.
- This also applies when the row is rejected for another reason, provided its `mbr_id` is valid.
- Store these in a `suppressions` table, separate from the winning version.
- Clearing an opt-out is a manual compliance action and is out of scope for v1.
- Parsing `do_not_contact`: `true`, `"true"`, `"yes"`, `"y"`, `"1"` and `1` (text trimmed, case-insensitive) are an opt-out, saved to `suppressions` and sticky. Only boolean `false` means no opt-out. Anything else, including missing and `"false"` as text, is consent unknown: not contactable, but not sticky.
- v2 `consent.outreach_status`: trim, lowercase, and turn spaces and hyphens into underscores. `opted_out` in any such form is sticky, even in a row that loses the merge or is rejected, with a warning if it was not exact. Only an exact `opted_in` allows contact, and it never clears an opt-out. Any other value is consent unknown. `date_of_death` is sticky.
- Any `do_not_contact` that is not a real boolean adds a data-quality warning. Do not reject the row for this.
- The same parsing applies to rejected rows with a valid `mbr_id`.
- Assumption for Nadia Thorne to confirm: the list of opt-out values above.

### Contactability
Every response containing a member includes `contactable` (boolean) and `contact_block_reasons` (array of `do_not_contact`, `deceased`, `consent_unknown`, `no_permitted_channel`).
- Not contactable: return `phone: null` and `allowed_channels: []`.
- `no_permitted_channel` means both `phone` and `sms` preferences are false.
- An unusable phone or a `wrong_number` outcome does NOT block contact or remove the member. Return `phone_status`: `ok`, `invalid` or `suspect`. An invalid phone is returned as null with no allowed channels.
- Put this logic in one function used by every route.

### Gaps
- Effective gaps = winning record's `open_gaps` minus gaps closed by a claim.
- A claim closes a gap when `note = closes_gap`, its `code` equals the gap code, and `service_date` falls in the same calendar year as the winner's `snapshot_date`.
- Claims stay stored, so re-ingesting an old export cannot reopen a gap.
- Assumption: a valid claim closes a gap by itself. Risk: CBP really depends on a controlled reading, which this feed does not contain.
- The feed has no reversal signal. Because gaps are derived, a corrected claim triggers a recompute. State this in the README.

### Claims
- Natural key: `(tenant_id, mbr_id, code, service_date)`. On conflict, keep the row with the later `received_date`; on a tie, use the content hash.
- Reject if a date is invalid or `received_date` is before `service_date`.
- A claim for an unknown member is stored as unmatched, shown in status counts, and applied if that member arrives later. No foreign key from claims to members.

### Idempotency
- Member version key: `(tenant_id, source, mbr_id, snapshot_date, content_hash)`. Hash canonical JSON with sorted keys.
- Replaying the same files changes no member, claim, gap or rejected-row count. Only the ingest-run history grows.
- One transaction per ingest, with a Postgres advisory lock per tenant.
- Ingest runs are recorded outside that transaction: insert a `running` row first, then mark it `succeeded` or `failed` with a safe error code (no PHI, no Postgres detail). Data changes still roll back completely. A run left `running` after a crash must not block later ingests.
- A member missing from an export is never deleted or deactivated.

### Rejected rows
- One bad row never fails the batch. Store it with reason codes, deduplicated by hash.
- Also reject: `open_gaps` containing anything but text; a claim with no `code` or an unknown `note`; text Postgres cannot store.
- Reject: missing or malformed `mbr_id`; unparseable `last_contact_at`; `last_contact_at` without a timezone; `last_contact_at` more than 24 hours in the future (it would win every merge); missing `open_gaps` array; unknown `risk_level`.
- v2 also: reject a `source_updated_at` that is missing, invalid, without a timezone, or more than 24 hours in the future.
- Inject the clock so the future check is testable.
- Do not reject for a bad phone or missing consent.
- Status output shows reason codes and counts only, never the raw row.

### Priority list
Include only contactable members with at least one effective open gap, for the given care manager. Sort by:
1. number of open gaps, descending
2. risk level: Very High, High, Moderate, Low
3. `last_contact_at` ascending, never-contacted first
4. `mbr_id` ascending, for a stable order

Why: one call can close two gaps, then the highest clinical risk, then whoever has waited longest. Return `rank` and a short `priority_reason` for each. My stage 1 note ranked by gaps then recency; risk was added after seeing `risk_level` in the data. Say so in the README.

## Security and privacy

- API key in `Authorization: Bearer`. Keys map to a tenant and a role (`agent` or `admin`). Store only SHA-256 hashes in the database.
- The tenant comes only from the key. Never accept it from a body, query or header.
- All primary keys and indexes start with `tenant_id`. Another tenant's record returns 404, not 403.
- No PHI in URLs. Each member has a random UUID `member_ref`, unrelated to `mbr_id`. Lookup by `mbr_id` uses a POST body.
- No PHI in logs. Log the route template, never the raw URL. Never log bodies, names, `mbr_id`, phones, validation input values, or Postgres error `detail`. Include request ID, tenant ID, status, duration and counts.
- Audit table: who (key ID), tenant, `member_ref`, action, request ID, time. Write one row for every member returned by any endpoint.
- The `/admin` page is open, with no sign-in (owner's decision). It shows counts and reason codes only, never member data or vendor free text. Ingest and the JSON status still need the admin key. End-user sessions for care managers belong to the calling app; say so in the README.
- Send `Cache-Control: no-store` on all member responses.

## API

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/healthz` | none | process is up |
| GET | `/readyz` | none | database reachable and migrations applied, else 503 |
| POST | `/v1/ingest` | admin | `{"source":"bundled"}` or `{"member_pages":[...],"claims":{...}}` |
| POST | `/v1/members/lookup` | agent | `{"mbr_id":"SYN-M-000123"}` |
| GET | `/v1/members/:member_ref` | agent | bookmarkable lookup by opaque ID |
| GET | `/v1/members` | agent | filters: `care_manager_id`, `gap`, `risk_level`, `contactable`; cursor and limit (max 100) |
| GET | `/v1/care-managers` | agent | IDs, display names, worklist counts |
| GET | `/v1/care-managers/:id/priorities` | agent | ranked list with limit |
| GET | `/v1/admin/status` | admin | JSON counts, last attempt and last success, rejected rows by reason |
| GET | `/admin` | none | Harborview's status as a plain HTML page, counts only |

- Admin can also call agent routes.
- `care_manager_id` is an ASCII slug, for example `Engström K.` becomes `engstrom-k`. Normalise names to NFC first.
- Search returns opted-out and deceased members, clearly flagged. The priority list excludes them.
- Ingest response: received, inserted, unchanged, rejected, and golden records changed. No member data.
- Errors: `{"error":{"code","message","request_id"}}`.
- On startup with `SEED_ON_START=true`, run the bundled ingest for the Harborview tenant through the same ingest function. Create a second demo tenant with no Harborview data.

## Tables

`tenants`, `api_keys`, `ingest_runs`, `member_versions` (raw JSONB plus parsed sort fields), `suppressions`, `claims`, `member_refs`, `golden_members` (derived and indexed for reads), `rejected_rows`, `access_audit`.

`golden_members` can be rebuilt entirely from `member_versions`, `suppressions` and `claims`. Recompute only the members touched by an ingest. `member_ref` lives in `member_refs`, keyed by `(tenant_id, mbr_id)`, so `golden_members` can be emptied and rebuilt without changing any link.

Indexes: `(tenant_id, mbr_id)` unique, `(tenant_id, member_ref)` unique on `member_refs`, and one supporting the priority sort by `(tenant_id, care_manager_id, ...)`.

Latency target: p95 member lookup under 200 ms at 5M records per tenant. Do not claim this was measured unless we measure it.

## Expected results from the supplied files

Calculated from the files before the build. Use them as an integration test:

These include the v2 file. The v1 files alone still give 112 members, 8 not contactable, CBP 96, BCS-E 25, and lists of 17/20/16/18/14/16.

- 114 golden members, 8 claims, 0 rejected rows
- 10 not contactable, including SYN-M-028424 and SYN-M-900102
- Effective open gaps across all members: CBP 98, BCS-E 27
- No open gaps left: SYN-M-545511, SYN-M-762443, SYN-M-603099
- SYN-M-055671 keeps only BCS-E
- 101 members across all priority lists

| Care manager | Count | First three |
|---|---|---|
| Alvarez R. | 16 | SYN-M-864289, SYN-M-160053, SYN-M-044604 |
| Brooks T. | 19 | SYN-M-381712, SYN-M-372299, SYN-M-225340 |
| Engström K. | 16 | SYN-M-177150, SYN-M-422610, SYN-M-656460 |
| Gomez L. | 18 | SYN-M-989005, SYN-M-216327, SYN-M-091947 |
| Huang J. | 15 | SYN-M-116515, SYN-M-373635, SYN-M-342879 |
| Jackson D. | 17 | SYN-M-542664, SYN-M-134449, SYN-M-996545 |

If a test disagrees with these, investigate. Do not edit the expected value to make it pass.

## Required tests

Merge
- Newest instant wins across mixed offsets where string comparison would give the wrong answer
- Same result for every arrival order
- Null timestamp loses; both tiebreaks are deterministic

Schema v2
- Either arrival order of v1 and v2 gives the same result; replay changes nothing; the duplicate row counts once
- A stale v2 does not override v1, but its `opted_out` still blocks; v2 `opted_in` does not clear a v1 opt-out
- Fields v2 does not have survive from v1
- Inexact spellings of `opted_out` are sticky; inexact `opted_in` is consent unknown
- Starting with `INGEST_V1_ENABLED=false` skips the bundled v1 pages, loads v2 and claims, and passes readiness

Suppression
- Newer record with `do_not_contact: false` does not clear an opt-out, including an older `"true"` as text
- Older record arriving late with an opt-out still applies it
- Rejected row with a valid ID and an opt-out still applies it
- `deceased_date` is sticky; missing consent is not contactable

Idempotency
- Ingest the files twice: identical counts and golden records
- Re-ingesting an old export does not reopen a claim-closed gap
- A forced failure leaves the data unchanged and is recorded as failed
- Emptying and rebuilding `golden_members` gives identical records and `member_ref`s

Priority
- Each sort key, the final tiebreak, exclusions, and the table above

Isolation and privacy
- The same `mbr_id` in two tenants stays separate; cross-tenant reads return 404
- Captured logs from an ingest, a lookup and a failed request contain no names, phones or `mbr_id`

Use a real Postgres for integration tests.

## Milestones

1. **Skeleton:** Fastify, health and readiness, migrations, Dockerfile, README stub. Deploy it.
2. **Domain logic:** pure functions with unit tests.
3. **Ingest:** validation, storage, recompute, rejected rows, replay test, seed.
4. **API:** auth, lookup, search, priorities, contact flags, audit, tenant isolation tests.
5. **Operability:** status JSON and page, log privacy test. Redeploy.
6. **Docs:** README, `ARCHITECTURE.md`, then check the live URL.

If time runs short, cut in this order: HTML styling, extra search filters, metrics. Never cut suppression, idempotency, tenant isolation or tests.

Stretch, only after milestone 6: `/metrics` and a merge audit trail. Rejected rows already serve as dead-letter storage.

## Documents

**README.md:** how to run locally and with Docker, example curl commands, assumptions and who confirms each, data issues found, why each technology was chosen (persistence, auth, framework), what was cut.

**ARCHITECTURE.md (300 words maximum):** answers three questions: how replay idempotency is guaranteed and tested, which data issues were found and how each affects agents, and scaling to 5M records per tenant. Cover the queue, backpressure, retries under rate limits, and what Postgres gives up. Points to use:
- At page size 50 and 5 requests/second, 5M records is 100,000 pages, about 5.6 hours for a full pull. So ask the vendor for incremental or bulk export.
- Queue one job per page, with bounded workers and a per-tenant token bucket; pause fetching when queue depth passes a limit.
- On 429, honour `Retry-After`; otherwise use exponential backoff with jitter, then dead-letter. Retries are safe because writes are idempotent.
- Partition by tenant, batch upserts, read replicas.
- Trade-offs: a single primary for writes, replica lag, vacuum cost, and weaker full-text search than a search engine. Suppression checks must not read from a lagging replica.

## Definition of done

- [ ] Deployed URL loads the supplied files and returns the expected results
- [ ] Ingest run twice on the live URL leaves counts unchanged
- [ ] An opted-out member is flagged in lookup and search, and absent from priorities
- [ ] The second tenant's key cannot see Harborview members
- [ ] Tests pass; the Docker image builds and runs
- [ ] No secrets in git history; demo keys go in the submission, not the repo
- [ ] README, ARCHITECTURE are within their limits