# Harborview golden-record service

Merges Atlasyn Health member exports and recent claims into one golden record per
member, and serves those records to care-management agents. All data is synthetic.

Two quality measures are tracked: BCS-E (breast cancer screening) and CBP (blood-pressure
control). An open gap is a measure the member has not met yet. [ARCHITECTURE.md](ARCHITECTURE.md)
summarises replay safety, the data issues and scaling to 5M records per tenant.

**Live:** https://api-production-51003cce.up.railway.app. The [status page](https://api-production-51003cce.up.railway.app/admin),
`/healthz` and `/readyz` are open. Everything else needs a key, which is not in this repo.

## Run locally

Needs Node.js 22+ and Docker.

```sh
npm ci
cp .env.example .env            # then fill in the three API keys
docker compose up -d --wait db   # Postgres on localhost:5433
npm run dev
```

```sh
curl localhost:3000/healthz   # {"status":"ok"}: the process is up
curl localhost:3000/readyz    # {"status":"ready"}: database reachable, migrations applied
```

## Use the API

Send a key as a bearer token. The tenant comes only from the key.

```sh
AGENT="Authorization: Bearer $HARBORVIEW_AGENT_KEY"
ADMIN="Authorization: Bearer $HARBORVIEW_ADMIN_KEY"
JSON="Content-Type: application/json"

curl -H "$AGENT" -H "$JSON" -d '{"mbr_id":"SYN-M-864289"}' localhost:3000/v1/members/lookup
curl -H "$AGENT" localhost:3000/v1/members/<member_ref>
curl -H "$AGENT" 'localhost:3000/v1/members?care_manager_id=alvarez-r&gap=CBP&contactable=true&limit=10'
curl -H "$AGENT" localhost:3000/v1/care-managers
curl -H "$AGENT" 'localhost:3000/v1/care-managers/alvarez-r/priorities?limit=5'

curl -H "$ADMIN" -H "$JSON" -d '{"source":"bundled"}' localhost:3000/v1/ingest
curl -H "$ADMIN" localhost:3000/v1/admin/status
```

Search accepts `care_manager_id`, `gap`, `risk_level`, `contactable`, `limit` (100 at most) and
`cursor`. An unknown query parameter is refused, so member details cannot end up in a URL unnoticed.

Harborview's status is also a plain page at `/admin`, open to anyone with the URL. It shows counts
and reason codes, never a member. Sessions for care managers belong to the app that calls this API.

## Run everything in Docker

```sh
docker compose --profile app up --build
```

## Test

The tests use a real Postgres. Each database test creates and drops its own database.

```sh
docker compose up -d --wait db
npm run typecheck
npm test
```

To check a running service from the outside (needs `curl` and `jq`):

```sh
set -a; source .env; set +a
./smoke.sh http://localhost:3000
```

Set `TEST_DATABASE_URL` to use a different server; its user must be able to create databases.

## Deploy (Railway)

1. Create a project with a Postgres service and a service from this repo. Railway builds the `Dockerfile`.
2. On the app service, set `DATABASE_URL` to `${{Postgres.DATABASE_URL}}`, `SEED_ON_START` to `true`,
   and the three API keys. Railway sets `PORT`. `INGEST_V1_ENABLED` is optional and defaults to `true`.
3. Set the health check path to `/readyz`.

The live service is deployed from a local checkout with `railway up --service api`, so a push to
GitHub does not redeploy it.

Migrations run at startup under an advisory lock, so there is no separate release step.

## Source schemas

Atlasyn exports come in two schemas, and both are accepted. A page with `schema_version: "2"` is
v2 ([data/schema_v2.md](data/schema_v2.md)); a page without one is v1. Each has its own mapper in
`src/ingest`, and both produce the same internal record, so the API does not change.

Atlasyn deprecated v1 on 2026-12-28. Set `INGEST_V1_ENABLED=false` to stop accepting it: posted v1
pages are refused with `v1_disabled`, and the bundled ingest loads only v2 and the claims. v1 data
already stored stays in use.

## Rules

**Identity.** A member is `(tenant_id, mbr_id)`. Names, phones and birth years are never matched.

**Merge, v1 against v1.** The version with the newest `last_contact_at` wins as a whole record, compared as a
UTC instant; never contacted counts as oldest. Ties go to the later `snapshot_date`, then the
higher content hash. Every version is stored and the winner is picked from all of them, so
arrival order never matters.

**Merge, v2 against v2.** Newest `source_updated_at`, then latest `exported_at`, then the higher
content hash.

**Merge, v2 against v1.** v2 wins only if the UTC date of its `source_updated_at` is after the
member's latest v1 `snapshot_date`. Otherwise v1 had already seen that change, and the v2 row is a
replay of older data. `last_contact_at` is not used here. With no v1 version, v2 is used.

**Where v2 is silent.** v2 has no sex, birth year or channel preferences. When it wins, they come
from the winning v1 version. If its `last_contact` is empty, v1's last contact time and outcome are
kept together. With no v1 version, sex and birth year are null, and `opted_in` allows phone but
not SMS. All of this is worked out again on every recompute, so arrival order does not matter.

**Suppression.** An opt-out or a date of death in any version, even an older or rejected one,
is permanent. In v2, `opted_out` in any spelling (`Opted-Out`, `OPTED OUT`) is an opt-out, only an
exact `opted_in` allows contact and it never clears an opt-out, and any other value is consent unknown. Clearing one is a manual compliance action and is not part of v1.

**Contact.** Every member returned has `contactable` and `contact_block_reasons`. A blocked
member is returned without a phone or channels. A bad phone or a `wrong_number` outcome does
not block a member; it shows in `phone_status`.

**Gaps.** Open gaps are the winner's `open_gaps` minus those closed by a claim. A claim closes a
gap when its note is `closes_gap`, the code matches, and the service date is in the same
calendar year as the winner's snapshot. Claims are kept, so an old export cannot reopen a gap.
The feed has no way to say a claim was reversed. A corrected claim with the same code and
service date and a later `received_date` replaces the first one, and the gaps are worked out again.

**Priority.** Contactable members with an open gap, sorted by:

1. most open gaps, because one call can close two
2. highest risk level
3. longest since the last contact, never contacted first
4. `mbr_id`, for a stable order

My stage 1 note ranked by gaps and then recency. I added risk after seeing `risk_level` in the data.

## Replay is safe

Loading the same files again changes no member, claim, gap or rejected row. Only the run history grows.

**How it is guaranteed**

- **Every row has a natural key.** A member version is keyed by tenant, source, `mbr_id`, snapshot
  date and a hash of its content with sorted keys. A claim is keyed by tenant, `mbr_id`, code and
  service date. A rejected row is keyed by its hash. The database refuses a second copy.
- **Golden records are derived.** They are worked out from everything stored, not adjusted step by
  step, so the same inputs give the same result in any order.
- **One transaction per ingest, one ingest at a time per tenant.** A failure leaves nothing half
  done, and two ingests cannot interleave. Retrying is always safe.

**How it is tested,** against a real Postgres

- The supplied files are ingested twice, and every stored row is compared before and after.
- Versions and claims arrive in different orders and give the same result.
- An old export is replayed after a claim closed a gap, and the gap stays closed.
- Three ingests of the same data run at once and store it once.
- A forced failure leaves the data unchanged, and the retry succeeds.
- On the live URL, two more ingests left every count unchanged.

## Data issues found

| Issue | What it means for an agent |
|---|---|
| 8 members have opted out, but 6 of them still have `phone` or `sms` set to true. | An agent reading only the channel flags would contact someone who said no. We return `contactable: false`, no phone and no channels, and leave them off priority lists. |
| 4 claims close a CBP gap after the 2026-12-21 snapshot, so the export still shows those gaps as open. The other 4 claims are informational. | Without the claims, agents would chase care already given. 3 members leave the priority lists, and SYN-M-055671 keeps only BCS-E. |
| 5 phones are unusable: SYN-M-539863, SYN-M-841450, SYN-M-785221, SYN-M-782887, SYN-M-461669. | The member stays on the list with `phone_status: invalid` and no number, so the agent knows to find a new one. |
| 19 members have `wrong_number` as their last outcome. | The number is returned as `suspect`. The agent should check who answers before discussing health. |
| 32 phone numbers are shared by more than one member, and 4 pairs share a full name. | We never match on either, so two people's records are not mixed. An agent must still confirm who they are speaking to. |
| 19 members have no `last_contact_at`. | They count as never contacted, so they come first among members with equal gaps and risk. |
| 23 timestamps use a -05:00 or -06:00 offset. | Compared as text, the wrong version could win or the waiting order could be wrong. We compare instants and return UTC. |
| 2 members were last contacted after the snapshot date: SYN-M-751865 and SYN-M-756003. | They are kept, with a value in `data_warnings`. The agent should treat that date with care. |
| Claims have no ID. | Two claims for the same member, code and day count as one, and the later `received_date` wins. |
| The v1 files have no duplicate members and nobody deceased. | Nothing changes for agents. |
| **In v2, all 5 members who are also in v1 have a different name and phone.** | Atlasyn does not reuse IDs, and names in these test exports are inconsistent, so we match on ID alone. When v2 wins, agents see the v2 name and phone. Each member has a `name_mismatch` warning, so an agent should confirm identity before discussing health. |
| v2 opts out SYN-M-028424, whom v1 allowed. | The member leaves the priority list, where they ranked third for Brooks T. |
| v2 reports SYN-M-900102 as deceased. They are not in v1. | The member can be looked up, but is never on a priority list. |
| The v2 row for SYN-M-106156 was last changed before the v1 snapshot. | It is stale, so agents keep seeing v1. |
| SYN-M-372299 is in the v2 file twice, with identical content. | It is stored once and listed once. |

## Assumptions

| Assumption | Who confirms |
|---|---|
| The newest `last_contact_at` wins the merge. | Decided by Daniel Thorne |
| Merge ties go to the later `snapshot_date`, then the higher content hash. This is our own choice. | Daniel Thorne |
| v2 beats v1 only when it changed on a later UTC day than the latest v1 snapshot. | Decided by Daniel Thorne |
| The same member ID in v1 and v2 is the same person, even though all 5 shared IDs have different names. | Confirmed by Daniel Thorne |
| v2 `opted_out` is read after trimming, lowercasing and turning spaces and hyphens into underscores. An inexact spelling is still a permanent opt-out, with a data-quality warning. `opted_in` must be exact; `Opted In`, for example, is consent unknown. | Nadia Thorne (compliance) |
| With no v1 version, v2 `opted_in` allows phone calls but not SMS. | Nadia Thorne (compliance) |
| A v2 row whose `last_contact.at` is invalid or more than 24 hours ahead is rejected, as in v1. | To be confirmed |
| Opt-out and deceased are permanent once seen in any version. | Rule owned by Nadia Thorne (compliance) |
| A valid `closes_gap` claim closes the gap by itself. The risk: CBP really depends on a controlled reading, which this feed does not contain. | To be confirmed |
| A claim counts for the calendar year of the winner's snapshot. | To be confirmed |
| A `last_contact_at` more than 24 hours in the future is an error, and the row is rejected, because it would win every merge. | To be confirmed |
| `do_not_contact` values `true`, `"true"`, `"yes"`, `"y"`, `"1"` and `1` (text trimmed, any case) are all opt-outs, and are permanent once seen. Only boolean `false` means no opt-out. Anything else, including `"false"` as text, is consent unknown: the member is not contactable, but a later clear answer can change that. Every value that is not a real boolean adds a data-quality warning. | Nadia Thorne (compliance) |
| A missing `phone` or `sms` preference counts as not permitted. If neither channel is permitted, the member is blocked with `no_permitted_channel`. | To be confirmed |
| Phone numbers are US numbers. Valid ones are returned as `+13035550101`; a number from any other country would be marked `invalid`. | To be confirmed |
| When a phone is unusable and the last outcome was `wrong_number`, `phone_status` is `invalid`, not `suspect`. | To be confirmed |
| A gap code listed twice in one record counts once, so it cannot raise a member's priority. | To be confirmed |
| A claim whose `note` is neither `closes_gap` nor `informational` is rejected, so a misspelling shows up in the rejected counts instead of quietly leaving a gap open. | To be confirmed |
| `open_gaps` containing anything but text, a claim with no `code`, and text Postgres cannot store are also rejected. | To be confirmed |
| An opt-out or death in a rejected row is kept even if we have no record of that member yet, and applies when they arrive. | Nadia Thorne (compliance) |

## Why these technologies

- **PostgreSQL with plain SQL:** an ingest must store versions, opt-outs, claims and golden
  records together or not at all, and one transaction does that. JSONB keeps each source row as
  it arrived. Without an ORM, the queries can be read as they run.
- **API keys, stored as SHA-256 hashes:** the callers are programs, not people, so there is no
  login flow to support. The key decides the tenant and the role, so a request cannot ask for
  another tenant.
- **Fastify with TypeScript:** small, with hooks that apply auth, `no-store` and safe logging
  to every route in one place. `zod` checks input and `pino` writes JSON logs.
- **Railway:** runs the Dockerfile next to a managed Postgres with little setup.

## Design notes

- **Blocked members carry no phone.** A database check refuses to store a phone number or
  contact channel on a golden record that is not contactable, as a second line of defence.
- **Failed ingests are recorded.** A run is saved as `running` before its data transaction
  and closed as `succeeded` or `failed` afterwards. A failure rolls back all data and stores
  only an error code. A run left `running` by a crash does not block later ones.
- **Members are audited before they are sent.** Every member in a response gets an audit row
  first. If that write fails, the request fails and no member data leaves.
- **Search pages by `member_ref`.** The cursor is in the URL, so it must not contain `mbr_id`.
- **Keys come from the environment.** At startup the stored hashes are made to match it, so
  changing a variable retires the old key.
- **The status page is open on purpose.** It has no sign-in, so it holds nothing about a member:
  gap codes are vendor text, so any code except CBP and BCS-E is only counted as "Other". The cost
  is that anyone can see how many members there are and whether ingests succeed. Loading data and
  the JSON status still need the admin key. For real patient data, put the page behind a login.
- **Logs are safe by default.** Errors are logged by type, code and stack frames, never by
  message, because Postgres quotes member data in its messages.
- **The bundled files belong to Harborview.** An admin of another tenant cannot load them.
- **Links survive a rebuild.** `member_ref` lives in its own table, so `golden_members` can be
  emptied and rebuilt from the stored versions, suppressions and claims.

## What I cut

- **Call outcomes are not captured in v1.** The worklist reflects a call only after a later
  export includes it. The next step would be a separate, append-only outcomes table that
  affects priority but not the merge winner.
- **No live vendor client.** The API address in `metadata.json` is fictional, so we ingest the files.
- **Clearing an opt-out** has no endpoint. It is a manual compliance action.
- **No metrics endpoint** and no history of past merge winners. The status page has the counts, and
  every version is stored.
- **No load test.** The target is a p95 member lookup under 200 ms at 5M records per tenant. The
  lookup uses the primary key, but the target has not been measured.
