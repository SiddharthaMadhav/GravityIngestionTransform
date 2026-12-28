# Harborview golden-record service

Merges Atlasyn Health member exports and recent claims into one golden record per
member, and serves those records to care-management agents. All data is synthetic.

**Status:** milestone 5 of 6. The API and the admin page are in place. The full
documentation and the deployment are still to come.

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

Migrations run at startup under an advisory lock, so there is no separate release step.

## Assumptions

| Assumption | Who confirms |
|---|---|
| `do_not_contact` values `true`, `"true"`, `"yes"`, `"y"`, `"1"` and `1` (text trimmed, any case) are all opt-outs, and are permanent once seen. Only boolean `false` means no opt-out. Anything else, including `"false"` as text, is consent unknown: the member is not contactable, but a later clear answer can change that. Every value that is not a real boolean adds a data-quality warning. | Nadia Thorne (compliance) |
| A missing `phone` or `sms` preference counts as not permitted. If neither channel is permitted, the member is blocked with `no_permitted_channel`. | To be confirmed |
| Phone numbers are US numbers. Valid ones are returned as `+13035550101`; a number from any other country would be marked `invalid`. | To be confirmed |
| When a phone is unusable and the last outcome was `wrong_number`, `phone_status` is `invalid`, not `suspect`. | To be confirmed |
| A gap code listed twice in one record counts once, so it cannot raise a member's priority. | To be confirmed |
| A claim whose `note` is neither `closes_gap` nor `informational` is rejected, so a misspelling shows up in the rejected counts instead of quietly leaving a gap open. | To be confirmed |
| `open_gaps` containing anything but text, a claim with no `code`, and text Postgres cannot store are also rejected. | To be confirmed |
| An opt-out or death in a rejected row is kept even if we have no record of that member yet, and applies when they arrive. | Nadia Thorne (compliance) |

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
