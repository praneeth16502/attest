# Scale benchmark: 1.08M grants

What was slow at a million grants, why, and what changed. Every number comes from `npm run bench`, run against the same database before and after the changes:

- **Before:** commit `e698d74`, [`results/bench-before.json`](results/bench-before.json).
- **After:** the commit that adds this file, [`results/bench-after.json`](results/bench-after.json).

## Results

| Path | Before | After | Fix |
|---|---|---|---|
| Risk run, first | 51.6 s | **9.7 s** | All three fixes below |
| Risk run, nightly re-run (median) | 45.6 s | **7.3 s** | Skip writes for unchanged findings; rules run concurrently; peer outlier groups in MongoDB |
| Campaign generation, 1,078,850 items (median of 3) | 57.1 s | **36.2 s** | Parallel `_id`-range workers; inserts overlap reads; identities loaded once |
| Reviewer list, p95 | 1,965 ms | **35 ms** | Per-reviewer counters instead of counting a million items per request |
| Campaign metrics, p95 (polled every 5 s) | 2,254 ms | **33 ms** | Same counters, summed server-side |
| Reviewer queue, first page, p95 | 19.6 ms | 19.5 ms | None needed: already served from one index (see below) |
| Reviewer queue, pages 2–10, p95 | 18.7 ms | 19.9 ms | None needed |
| Item detail, p95 | 7.0 ms | 6.2 ms | None needed |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="img/benchmark-dark.svg">
  <img alt="Before and after profiling at 1.08M grants" src="img/benchmark-light.svg" width="880">
</picture>

**Correctness check.** `npm run findings:digest` hashes every finding: its fingerprint, identity, app, accounts, grants, severity and full evidence. The digest of all 100,518 findings was byte-identical before and after (`5cda8a19…`). A new test checks that the per-reviewer counters equal a fresh count of the items after decisions and reassignments.

**Setup.**
- 12-core Intel i7-9750H, 16 GB, Node 26, MongoDB 8.3.16 (single node, local disk).
- The synthetic company is seeded with `npm run seed -- --scale full` at a fixed `--now`.
- Risk runs: one first run (findings cleared), then two re-runs.
- Campaigns: three runs, each from an empty review state.
- API: real HTTP after a 20-request warm-up:
  - 1,000 first-page queue requests across 200 reviewers;
  - 180 deep pages;
  - 500 item details;
  - 30 each of the reviewer list and campaign metrics.

## What was slow, and why

### The risk run spent most of its time waiting

A CPU profile (`node --cpu-prof`) of the 49 s run showed Node **idle for 28 s**. Most of the remaining time went to BSON decoding and garbage collection. Two things accounted for the waiting.

**1. Every finding was rewritten on every run, one round trip at a time.** The writer upserted each finding with an update pipeline, to keep its first-seen date, status and exemption. That was right for correctness but serial: unused access alone did 77,496 upserts, taking 9.2 s of round trips. A nightly re-run changes almost none of them.

Now each finding stores a hash of its content. Per batch of 1,000, the writer:
- reads the existing `{fingerprint, contentHash, status}` with one `$in` query;
- inserts new findings with `insertMany`;
- moves every unchanged open finding forward with **one** `updateMany` of `lastDetectedAt`;
- sends only changed findings through the full upsert.

Up to two batches are in flight per rule. A batch that races another writer falls back to the upsert, so the result is the same either way.

**2. The six rules ran one after another**, each mostly waiting on MongoDB. They're independent, so they now run concurrently, each with its own writer. The cost is memory: peak RSS rose from about 300 MB to about 750 MB.

**3. Peer outlier read every grant into Node, twice.** For "what share of your peers hold this role", it streamed all 1.08M grants to count holders, then streamed them again to find outliers. Accounts went through the same treatment to count peers. Each full grant scan cost about 6.2 s of decoding.

Now MongoDB does the grouping. Two `$group` aggregations run at once:
- non-low grants grouped by identity, as role lists;
- live accounts grouped by identity, as app lists.

Together they take about 2 s and return about 95k small documents instead of 1.7M. Node counts peers and holders from those, works out which (identity, role) pairs are rare, and fetches only the grants for those identities. Alone, the rule went from 22 s to 4.5 s.

A first run is slower than a re-run (9.7 s vs 7.3 s) because every finding is new and goes through `insertMany`.

### Campaign generation was round-trip bound

The profile showed the same pattern: 44 of 80 s idle. Each 1,000-grant batch made up to four queries one after another, then inserted. In the new version:
- six workers each take an `_id` range of the grants (ObjectIds sort by creation time, so ranges are cheap to cut);
- each worker overlaps its insert with reading its next batch;
- all identities, about 50k small documents, load once instead of in two lookups per batch.

Item counts, routing and priority are unchanged.

**What's left:** the 36 s is now mostly Node encoding and decoding a million BSON documents on one thread. Worker threads could split that, but campaigns are generated once a quarter, so I stopped here.

### The dashboard counted a million items every 5 seconds

The reviewer list and campaign metrics both ran a `$group` over every review item in the campaign: about 2 s each. The dashboard polls metrics every 5 s, so one open tab kept a core busy.

The fix is a `reviewerWorkload` collection: one row per reviewer per campaign with `total`, `pending` and `attentionPending`.
- It is built once when a campaign is generated.
- It is kept current with `$inc` on every decision and reassignment. A reassignment uses `findOneAndUpdate` with `returnDocument: "before"`, so the count moves from whoever actually held the item.
- Metrics sum the rows server-side, which matters because a campaign at this scale has 9,632 reviewers.

**Trade-off:** MongoDB here runs without transactions, so an item update and its counter update are two writes. A crash between them leaves a counter off by one until `rebuildWorkload` recounts from the items. That's acceptable for a progress display, not for an audit record, and the audit record (decisions) is still written per item.

### Why the queue needed nothing

`explain("executionStats")` for the busiest reviewer's first page (70,436 pending items):

```
LIMIT < PROJECTION_SIMPLE < FETCH < IXSCAN(reviewer_queue)
keysExamined 51, docsExamined 51, returned 51, 0 ms
```

The `reviewer_queue` index is `{campaignId, reviewerId, status, riskScore: -1, _id: 1}`. It matches the filter and the sort, and keyset pagination continues from the last `(riskScore, _id)`. Page 10 therefore costs the same as page 1, and there's no in-memory sort. The ~20 ms p95 is HTTP plus serializing 50 items with their evidence.

## Reproducing

```bash
npm run seed -- --scale full --now 2026-12-12   # ~37 min, 1.08M grants
npm run bench -- --label mine                   # risk ×3, campaign ×3, API latency
npm run findings:digest                         # compare across code changes
```

`MONGO_URL` and `MONGO_DB` choose the database. `--only risk,campaign,api` runs one phase.
