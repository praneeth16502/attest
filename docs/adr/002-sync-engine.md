# ADR-002: Sync engine

- **Status:** Accepted
- **Date:** 2026-12-12

## Context

Attest pulls identities, entitlements and grants from SaaS APIs that:
- page their results (page numbers or opaque cursors), often with nested lists (GitHub teams → members, repos → collaborators);
- rate-limit, both with an hourly budget and with short-term "secondary" limits answered by `429`/`403` + `Retry-After`;
- fail now and then (5xx, timeouts) and occasionally return data that's mid-change;
- can't always say what changed since last time.

The sync has to be safe to retry at any point, keep going past a bad page, never conclude "deleted" from an incomplete picture, and stay simple to extend: adding an app should be one file.

## Decision

### 1. One job per (connector, resource, page)

A sync run is a document in `syncRuns`. Its work is a chain of BullMQ jobs, one per page: a job fetches a page, writes it, then enqueues the next page from the connector's cursor. Code: [`src/sync/engine.ts`](../../src/sync/engine.ts).

- **Small units of work**: a failure costs one page, not a whole sync, and the retry resumes from the stored cursor.
- **Deterministic job ids** (`runId_resource_cursor`): enqueueing the same page twice is a no-op while BullMQ keeps the job (24 h).
- **The engine is stateless**: all progress lives on the `syncRuns` document, so any worker can pick up any page.

Pages within one resource are sequential because cursors are. Parallelism comes from resources running side by side, and from many connectors syncing at once.

### 2. Phases, because later resources reference earlier ones

| Phase | Resources | Why it waits |
|---|---|---|
| 1 | users, entitlements | nothing |
| 2 | non-human identities | NHI owners resolve through user accounts |
| 3 | grants | grants resolve accounts and entitlements by external id |

When a resource finishes, the engine flips the next phase's resources from `pending` to `running` with a **conditional update** (`{state: "pending"}` → `running`). If two workers finish the last two resources of a phase at the same moment, only one update matches, so the next phase is enqueued exactly once. Finishing the run is guarded the same way (`status: "running"` → final status).

### 3. Idempotent writes

The normaliser ([`src/sync/writer.ts`](../../src/sync/writer.ts)) upserts on natural keys (ADR-001): `(appId, externalId)` for accounts and entitlements, `(accountId, entitlementId)` for grants, email for humans, and `appId:externalId` for NHIs. Running the same page twice converges to the same state; there's a test that runs every job twice.

Each page costs **one read and at most two writes per collection**:
1. `find({externalId: {$in: page}})`, fetching only `sourceHash` and `identityId`;
2. `bulkWrite` (unordered) for records whose hash or identity link changed;
3. one `updateMany` stamping `lastSeenRunId` on the unchanged ones.

**Why not skip unchanged records with a filter on the upsert?** `updateOne({externalId, sourceHash: {$ne: h}}, …, {upsert: true})` looks neat, but when the record exists with the same hash the filter matches nothing, so Mongo tries to *insert*, and the unique index throws `E11000`. Reading the hashes first avoids that.

### 4. Deletions: tombstones, only after a complete full sync

Every record a run sees gets `lastSeenRunId`. When a **full** run finishes with **every resource succeeded**, one `updateMany` per collection sets `missingSince` on records in that app with a different `lastSeenRunId`. Index: `{appId: 1, lastSeenRunId: 1}`.

A partial run never sweeps: a failed grants page would otherwise look like thousands of revoked grants. There's a test for exactly this. Incremental runs never sweep either, because "not returned" means "not changed", not "gone".

**Cost:** stamping `lastSeenRunId` is a write per unchanged record, which partly undoes what the hash check saves. It's one `updateMany` per page and only touches one field and one index. It hasn't been isolated in a profile yet; the benchmark covered the risk run, campaigns and the API, not sync. Seeding 1.08M grants through the engine took 37 minutes with the process mostly idle (126 s of CPU), so the database round trips are the place to look first. If stamping turns out too expensive, the alternative is to keep the run's seen ids in a Redis set and diff at the end. That moves cost from Mongo writes to Redis memory: ~1M ids for the largest app.

### 5. Rate limits: two layers

1. **Client-side token bucket** per connector ([`src/sync/tokenBucket.ts`](../../src/sync/tokenBucket.ts)). It smooths bursts so the sync doesn't trip GitHub's secondary limits (default 5 req/s, burst 20).
2. **The provider's answer wins.** A `429`, or a `403` with `Retry-After` or `x-ratelimit-remaining: 0`, becomes `RateLimitedError(waitMs)`. The worker calls `worker.rateLimit(waitMs)` and throws BullMQ's `RateLimitError`: the queue pauses, and the job goes back to waiting **without using up an attempt**.

`worker.rateLimit` pauses a whole queue, so there is **one queue per connector** (`sync-<connectorId>`). One org hitting its GitHub budget doesn't stall another org's Slack sync.

The token bucket is per process. With N worker processes per connector, each should get `rate / N`, or the bucket moves into Redis. For v1, one worker process per connector is enough.

### 6. Failures

| Error | Handling |
|---|---|
| Rate limit | pause the queue for Retry-After; the attempt isn't counted |
| 4xx (bad token, no access, 404 on a list) | `UnrecoverableError`: fail now, since retrying wastes the API budget |
| 404 on an inner list (team or repo deleted mid-sync) | treated as empty |
| Anything else (5xx, network) | up to 5 attempts, exponential backoff from 1 s with 50% jitter |

After the last attempt the job stays in BullMQ's failed set (`removeOnFail: false`), which is the dead-letter record. The engine marks the resource `failed` with the error, the run carries on with the remaining resources, and it finishes as `partial`.

Counters on `syncRuns` are `$inc`'d per page, so a page that's retried after a successful write is counted twice. They're for monitoring, not accounting, and the type says so.

### 7. Connector interface

```ts
interface Connector {
  capabilities: { incremental; lastLogin; grantLastUsed; nonHumanIdentities };
  listUsers(opts): Promise<Page<SourceUser>>;
  listNonHumanIdentities(opts): Promise<Page<SourceNonHumanIdentity>>;
  listEntitlements(opts): Promise<Page<SourceEntitlement>>;
  listGrants(opts): Promise<Page<SourceGrant>>;
}
```

Connectors return plain source records keyed by external id, and know nothing about Mongo. `capabilities` is explicit, so the README can show what each source really provides and the risk engine can tell "never used" from "the source doesn't say".

All three connectors share one small stage machine ([`src/connectors/stages.ts`](../../src/connectors/stages.ts)). A resource is a list of stages: fixed items, a paged list, or a nested list (teams → members, users → OAuth tokens, channels → members). The cursor is `{stage, outerToken, index, innerToken}`, base64url-encoded. Tokens are opaque strings, so GitHub's page numbers, Google's `pageToken` and Slack's `next_cursor` all fit the same machine. The outer page is cached while its items are walked, so it isn't fetched again for every inner page.

Each provider signals rate limits differently, and the HTTP client maps all of them onto `RateLimitedError`:

| Provider | Signal |
|---|---|
| GitHub | `429`, or `403` + `Retry-After` / `x-ratelimit-remaining: 0` |
| Google | `429`, or `403` with reason `rateLimitExceeded` / `userRateLimitExceeded` in the body (no `Retry-After`; waits 30 s) |
| Slack | `429` + `Retry-After`, or HTTP 200 with `ok: false, error: "ratelimited"` |

Slack reports most errors as HTTP 200 with `ok: false`, so `SlackApiError` maps its codes onto HTTP statuses: `invalid_auth` → 401 (fail now), `missing_scope` → 403, `channel_not_found` → 404 (treated as gone), `internal_error` → 500 (retry).

## People across apps

Google Workspace is authoritative for people. Its users carry `person: {department, managerEmail, status}`, which the normaliser writes onto the identity. Other sources never set `person`, so a Slack account can't overwrite a department. Every source that has an email links its accounts to the identity with that email. A manager who hasn't been synced yet is created as a placeholder identity, so `managerId` resolves right away.

## What each connector can't see

### GitHub

| Data | Available? | Why |
|---|---|---|
| Members, outside collaborators, teams, repo roles, App installations | ✅ | REST API, org-owner token |
| Member email (identity linking) | ❌ | private by default; needs Google Workspace or SAML (`externalIdentities`) |
| Last login, per-grant last use | ❌ | needs the Enterprise audit log |
| Who installed an App (NHI owner) | ❌ | not in the installations API |
| Access via team → repo | ⏳ | teams are modelled as groups; expanding team repo permissions into `source: group` grants is next |

### Google Workspace

Service account with domain-wide delegation, impersonating an admin. A Workspace trial works; a free Gmail account doesn't.

| Data | Available? | Notes |
|---|---|---|
| Users, department, manager, suspension, last login | ✅ | Directory API |
| Admin roles (direct) and group membership | ✅ | group-assigned roles and nested groups not expanded yet |
| Third-party OAuth apps and their scopes | ✅ | one request per user (`tokens.list`) |
| Group members outside the domain | ❌ | no user record, so counted as unresolved |
| Per-grant last used | ❌ | needs the Reports API (token activity); a later addition |
| GCP service accounts | ❌ | they live in Cloud IAM, not Workspace |

### Slack

Bot token with `users:read`, `users:read.email`, `usergroups:read`, `groups:read`.

| Data | Available? | Notes |
|---|---|---|
| Users with email, roles, guests, bots | ✅ | `users.list` |
| User groups | 💲 | paid plans only; empty on free |
| Private channels and members | ⚠️ | only channels the bot has been added to |
| Last login | ❌ | `team.accessLogs` needs a paid plan |
| Installed apps and their scopes, bot owners | ❌ | `admin.apps.*` needs Enterprise Grid |

## Consequences

- Retries, duplicate deliveries and concurrent workers are all safe by construction, and the integration tests cover the first two.
- Per-page round trips are fixed (about 3 per collection touched), so sync time scales with pages, not records.
- Incremental sync is supported by the engine (`updatedSince` from the last successful run) but none of the v1 connectors offer it yet. GitHub doesn't for these resources.
