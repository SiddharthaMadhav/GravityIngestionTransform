# Architecture

Details are in the [README](README.md).

## Is replay safe?

**Guaranteed by:** natural keys that include a content hash for member versions, so the database refuses duplicates; golden records derived from everything stored, so order never matters; and one locked transaction per ingest.

**Tested by:** ingesting the files twice and comparing every stored row, shuffling arrival order, replaying an old export after a claim, running ingests in parallel, and forcing a failure.

## Which data issues affect agents?

- **6 of 8 opted-out members still allow phone or SMS:** blocked, with no number returned.
- **4 claims are newer than the export:** gaps close, so agents don't chase completed care.
- **5 unusable phones, 19 wrong numbers:** members stay listed, marked `invalid` or `suspect`.
- **32 shared phones, 4 shared names:** never used for matching; agents must confirm identity.
- **Mixed time zones, 19 never contacted:** compared as UTC; never contacted ranks first among equals.

## How does it scale to 5M records per tenant?

A full pull is 100,000 pages at 5 requests per second: 5.6 hours. Ask the vendor for incremental or bulk export.

- **Queue:** one job and transaction per page, with bounded workers.
- **Backpressure:** a token bucket per tenant; fetching pauses when the queue is too deep.
- **Retries:** honour `Retry-After` on 429; otherwise exponential backoff with jitter, then dead-letter.
- **Storage:** partition by tenant, batch upserts, add read replicas.

**What Postgres gives up:** one primary takes all writes; replicas lag, so contact flags must come from the primary; frequent updates cost vacuum work; text search is weaker than a search engine's.

The 200 ms p95 lookup target is not yet measured.
