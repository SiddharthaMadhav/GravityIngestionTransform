# Scaling to 5M records per tenant

**Today:** one process ingests a batch in one transaction. That suits thousands of rows, not millions.

**The vendor API is the first limit.** At 50 records per page and 5 requests per second, 5M records is 100,000 pages, about 5.6 hours. First, ask the vendor for incremental or bulk export.

**Queue.** One job per page, each its own transaction. A page can be processed in any order, because the winner is chosen from all stored versions. Start with a Postgres jobs table; move to a broker only if it becomes the bottleneck.

**Backpressure.** A fixed number of workers, and one token bucket per tenant at 5 requests per second, so one tenant cannot starve another. Fetching pauses when the queue passes a set depth and resumes when it drains.

**Retries.** On 429, wait for `Retry-After`. On other temporary errors, use exponential backoff with jitter. After a few attempts, the job goes to a dead-letter table for review. Retrying is safe because writes are idempotent.

**Storage.** Partition tables by tenant; every key already starts with `tenant_id`. Keep upserts batched and recompute only the members in each page. Read replicas can serve reads, except contact flags.

**What Postgres gives up**

- One primary takes all writes. Past its limit, split tenants across databases.
- Replicas lag. Contact flags must come from the primary, or someone who just opted out could be called.
- Frequent updates to golden records leave dead rows, so vacuum needs tuning.
- Full-text search is weaker than a search engine's. We look up by ID and filter, so this is acceptable for now.

**Not measured:** the target is a p95 lookup under 200 ms. Load-test it at 5M rows before promising it.
