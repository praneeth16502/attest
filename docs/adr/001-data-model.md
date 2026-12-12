# ADR-001: Canonical data model on MongoDB

- **Status:** Accepted. Hot indexes confirmed with `explain()` at 1.08M grants ([benchmark.md](../benchmark.md))
- **Date:** 2026-12-12

## Context

Attest pulls identities and access from several SaaS apps (GitHub, Google Workspace, Slack, plus a synthetic source for scale tests) and has to answer four kinds of question quickly:

1. **Per identity:** what can this person, service account or agent access, across all apps? (review item detail, SoD checks)
2. **Per entitlement:** who holds this role or scope? (peer comparison, SoD policy expansion)
3. **Per time:** which grants haven't been used in N days? (dormant access)
4. **Per reviewer:** what's in my queue for this campaign, riskiest first? (the reviewer queue API, which is the latency users notice)

Expected scale for the benchmark: 50k identities (10k non-human), 200 apps, **1M+ grants**. Grants are rewritten on every sync, so the write path matters as much as the read path.

## Decision

Model the canonical data as separate, referenced collections:

| Collection | Role | Approx. size at benchmark |
|---|---|---|
| `identities` | one real-world actor; `kind: human \| service \| agent \| bot` | 50k |
| `accounts` | an identity's account in one app | ~150k |
| `entitlements` | a role, group, scope or permission in one app | ~20k |
| `grants` | an account holding an entitlement | **1M+** |
| `findings` | risk-rule output with keyed `evidence` | tens of thousands |
| `reviewItems`, `decisions`, `remediationTasks` | campaign workflow | per campaign |

Types live in [`src/db/collections.ts`](../../src/db/collections.ts) and indexes, each with the query it serves, in [`src/db/indexes.ts`](../../src/db/indexes.ts).

### 1. `grants` is its own collection, not an array inside `accounts`

An admin or service account in a large app can hold thousands of grants. Embedding them would:
- push hot documents towards the 16 MB limit and make every sync rewrite the whole array;
- make "who holds entitlement X" a multikey scan across every account;
- make per-grant fields (`lastUsedAt`, `missingSince`, `sourceHash`) awkward to update independently.

Grants change on their own schedule, so they are documents of their own. Entitlements, likewise, are referenced and not embedded, because one entitlement is shared by many grants.

### 2. `grants` copies `identityId` and `appId`

Without the copies, question 1 needs `accounts → grants` via `$lookup` for every identity. With them, it's one indexed range scan on `{identityId: 1, appId: 1}`, and the prefix serves "everything for this identity" as well.

**Cost:** when identity resolution relinks an account to a different identity, every grant on that account needs an `updateMany({accountId}, {$set: {identityId}})`. That's rare (relinks happen on merges and corrections, not on every sync) and bounded by the account's grant count, so it's a good trade.

### 3. Idempotent sync via natural keys + `sourceHash`

- Unique `{appId, externalId}` on `accounts` and `entitlements`, and unique `{accountId, entitlementId}` on `grants`, so a retried sync job upserts instead of duplicating.
- Each record stores a `sourceHash` of its normalised source form. If the hash hasn't changed, the write is skipped. Most records don't change between syncs, so this turns most of a full sync into reads.

### 4. Deletes are tombstones (`missingSince`), not hard deletes

When a full sync stops seeing an account, entitlement or grant, it sets `missingSince` instead of deleting it. Reasons:
- A connector bug or a partial page failure shouldn't wipe out access history and open findings.
- Reviewers and auditors need to see that access *existed* and when it went away.
- A record that reappears just has `missingSince` unset.

Records with `missingSince` older than a retention window are purged by a scheduled job. Only **full** syncs may set `missingSince`; incremental syncs can't tell a deletion from "not changed".

### 5. Indexes

| Index | Query |
|---|---|
| `grants {identityId:1, appId:1}` | all access for an identity (optionally in one app) |
| `grants {entitlementId:1}` | holders of an entitlement |
| `grants {lastUsedAt:1}` (sparse) | dormant-access rule |
| `reviewItems {campaignId:1, reviewerId:1, status:1, riskScore:-1}` | reviewer queue, sorted by risk with no in-memory sort |
| unique natural keys (see 3) | sync upserts |

The reviewer queue index extends the planned `{campaignId, reviewerId, status}` with `riskScore: -1`. Without it, "pending items for me, riskiest first" would need a blocking in-memory sort, which is exactly what goes wrong at 9k items per campaign.

Every index slows down writes on a collection that sync rewrites constantly, so each one in `indexes.ts` has to name its query. At 1.08M grants, `explain()` confirms the hot ones ([benchmark.md](../benchmark.md)):
- The busiest reviewer's first page (70,436 pending items) reads 51 index keys for 51 results, with no in-memory sort.
- One person's live grants are a scan of `identity_app` that fetches exactly the documents it returns.

The rarely used ones haven't been audited one by one.

## Why MongoDB and not Postgres?

Postgres would be a reasonable choice, and parts of this workload are relational: SoD checks and peer comparison are joins and group-bys. The reasons for Mongo here:

- **The ingest side is document-shaped.** Each connector returns differently shaped records. Raw staging keeps them as-is, and the canonical collections are written with bulk upserts keyed on natural ids. That maps directly onto `bulkWrite` with `upsert: true`.
- **The hot read paths don't need joins** once `grants` carries `identityId` and `appId` (decision 2). The join-heavy work (risk rules) is batch work that runs as aggregation pipelines after a sync, not on request.
- **Schema changes per connector** (a new scope type, NHI metadata) don't need migrations on the 1M-row table.

**What we give up:**
- No foreign keys. Referential integrity (a grant pointing at a missing account) is enforced by the normaliser and checked by a consistency job.
- No multi-document transactions on the hot path. Each sync page is made idempotent instead, so a retry converges.
- Peer comparison and SoD are more verbose as aggregation pipelines than as SQL. If they turn out to be the bottleneck in the benchmark, the fallback is a precomputed `identityEntitlements` rollup per identity, refreshed after each sync.

## Consequences

- Identity relinks fan out to grants (decision 2). This is acceptable because they're rare.
- Tombstones mean every read path filters `missingSince: {$exists: false}`. In the benchmark's data it costs nothing: the synthetic company has no tombstoned grants, so queries fetch exactly what they return. That also means it's unmeasured under real churn. If tombstones pile up, the fix is partial indexes on live records, or purging tombstones after a retention period.
- The model is single-tenant. Multi-tenant would add `tenantId` as the first field of every compound index; that's listed under "what I'd do next".
