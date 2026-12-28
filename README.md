# Harborview golden-record service

Merges Atlasyn Health member exports and recent claims into one golden record per
member, and serves those records to care-management agents. All data is synthetic.

Two quality measures are tracked: BCS-E (breast cancer screening) and CBP (blood-pressure
control). An open gap is a measure the member has not met yet. How this would grow to 5M
records per tenant is in [ARCHITECTURE.md](ARCHITECTURE.md).

**Live:** https://api-production-51003cce.up.railway.app (`/healthz` and `/readyz` are open;
everything else needs a key, which is not in this repo)

## Run locally

Needs Node.js 22+ and Docker.

```sh
npm ci
cp .env.example .env            # then fill in the API keys and SESSION_SECRET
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

The same status is a plain page at `/admin`: sign in with the admin key. The session ends after
15 minutes without activity, because workstations are shared. This covers only our admin page;
sessions for care managers belong to the app that calls this API.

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

Set `TEST_DATABASE_URL` to use a different server; its user must be able to create databases.

## Deploy (Railway)

1. Create a project with a Postgres service and a service from this repo. Railway builds the `Dockerfile`.
2. On the app service, set `DATABASE_URL` to `${{Postgres.DATABASE_URL}}`, `SEED_ON_START` to `true`,
   the three API keys and `SESSION_SECRET`. Railway sets `PORT`.
3. Set the health check path to `/readyz`.

The live service is deployed from a local checkout with `railway up --service api`, so a push to
GitHub does not redeploy it.

Migrations run at startup under an advisory lock, so there is no separate release step.

## Rules

**Identity.** A member is `(tenant_id, mbr_id)`. Names, phones and birth years are never matched.

**Merge.** The version with the newest `last_contact_at` wins as a whole record, compared as a
UTC instant; never contacted counts as oldest. Ties go to the later `snapshot_date`, then the
higher content hash. Every version is stored and the winner is picked from all of them, so
arrival order never matters.

**Suppression.** An opt-out or a `deceased_date` in any version, even an older or rejected one,
is permanent. Clearing one is a manual compliance action and is not part of v1.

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

## Data issues found

- 112 members with 112 unique IDs and no duplicates, so merge conflicts are tested with our own fixtures.
- Claims have no ID, so the key is member, code and service date.
- Of the 8 claims, 4 close a CBP gap and 4 are informational. The 4 closing claims are dated after
  the 2026-12-21 snapshot, so the export still shows those gaps as open.
- 8 members have opted out, and 6 of them still have `phone` or `sms` set to true.
- 19 members have no `last_contact_at`. 23 timestamps use a -05:00 or -06:00 offset, so comparing
  them as text would be wrong.
- 2 members were last contacted after the snapshot date: SYN-M-751865 and SYN-M-756003. They are
  kept, with a warning.
- 5 phones are unusable: SYN-M-539863, SYN-M-841450, SYN-M-785221, SYN-M-782887 and SYN-M-461669.
- 19 members have `wrong_number` as their last outcome.
- 32 phone numbers are shared by more than one member, and 4 pairs share a full name. Neither
  means they are the same person.
- Nobody in the files is deceased, so that rule is tested with fixtures.

## Assumptions

| Assumption | Who confirms |
|---|---|
| The newest `last_contact_at` wins the merge. | Decided by Daniel Thorne |
| Merge ties go to the later `snapshot_date`, then the higher content hash. This is our own choice. | Daniel Thorne |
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
- **Admin sessions hold no secret.** The cookie is a signed key ID and expiry time. The key is
  checked again on every visit, so retiring it ends its sessions. Signing out clears the cookie
  in that browser; a copy taken earlier would still work until its 15 minutes are up.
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
