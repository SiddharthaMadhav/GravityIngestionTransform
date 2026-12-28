# Harborview golden-record service

Merges Atlasyn Health member exports and recent claims into one golden record per
member, and serves those records to care-management agents. All data is synthetic.

**Status:** milestone 2 of 6. The merge, gap, contactability and priority rules exist as
tested functions in `src/domain`. Nothing is ingested or served yet.

## Run locally

Needs Node.js 22+ and Docker.

```sh
npm ci
cp .env.example .env
docker compose up -d --wait db   # Postgres on localhost:5433
npm run dev
```

```sh
curl localhost:3000/healthz   # {"status":"ok"}: the process is up
curl localhost:3000/readyz    # {"status":"ready"}: database reachable, migrations applied
```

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
2. On the app service, set `DATABASE_URL` to `${{Postgres.DATABASE_URL}}`. Railway sets `PORT`.
3. Set the health check path to `/readyz`.

Migrations run at startup under an advisory lock, so there is no separate release step.

## What I cut

- **Call outcomes are not captured in v1.** The worklist reflects a call only after a later
  export includes it. The next step would be a separate, append-only outcomes table that
  affects priority but not the merge winner.
