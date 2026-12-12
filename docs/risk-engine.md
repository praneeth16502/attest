# Risk engine

Six deterministic rules turn synced access into **findings**. No rule needs an LLM. Each finding carries flat, keyed **evidence**, which the AI recommender reads and is only allowed to cite. Code: [`src/risk/rules.ts`](../src/risk/rules.ts) and [`src/risk/engine.ts`](../src/risk/engine.ts).

## Rules

All rules look only at live records: no `missingSince`, and accounts with `status: "active"`.

| Finding | Fires when | One finding per | Severity | Key evidence |
|---|---|---|---|---|
| `dormant_access` | no login for `dormantDays` (90), or a grant unused for 90 days while the account still logs in | account | riskiest dormant entitlement, one step down | `basis` (login/usage), `daysSinceLogin`, `daysSinceLastUse`, `dormantEntitlements` |
| `orphaned_account` | the person departed or is suspended; or a non-human identity's owner left, or it has no owner | account | high if sensitive access and someone left; low/medium otherwise | `reason`, `identityStatus`, `ownerName`, `ownerStatus`, `sensitiveGrantCount` |
| `peer_outlier` | a medium+ risk grant held by under 3% of peers who use the same app (peers = same department, or same kind for NHIs; at least 10 peers) | grant | the entitlement's risk | `peerGroup`, `peersWithAppAccess`, `peersWithEntitlement`, `peerShare` |
| `sod_conflict` | one identity holds both sides of an `sodPolicy` | (policy, identity) | the policy's | `policy`, `leftHeld`, `rightHeld` |
| `shared_credential` | accounts of 2+ identities in one app authenticate with the same credential fingerprint | (app, credential) | critical if it reaches sensitive access, else high | `credentialId`, `identityCount`, `identities`, `entitlements` |
| `sensitive_external` | an external account (guest, outside collaborator, contractor) holds a sensitive entitlement | account | the riskiest such entitlement | `sensitiveEntitlements`, `account` |

Why peers are "people in the same department **who use the app**": rare-but-normal roles (a team lead, say) shouldn't look like outliers just because most of the department never opens that app. The denominator is accounts per (app, group), counted from `accounts`, where each identity has at most one account per app, so no distinct-count is needed.

## Lifecycle

- Findings are upserted by `fingerprint` (e.g. `dormant_access:<accountId>`), so a finding keeps its `_id` and `detectedAt` from run to run.
- After a **complete** run, open findings that run didn't detect become `resolved`. If any rule throws, nothing is resolved, because a crashed rule must not look like fixed access.
- `exempted` findings stay exempted when re-detected (SoD exemptions with an expiry date come with campaigns, Days 8–9).
- A resolved finding that comes back is **reopened**: same `_id`, `resolvedAt` cleared.

The upsert is a pipeline update, so status logic runs inside Mongo in one round trip per batch of 1,000:

```js
status:     { $cond: [{ $eq: ["$status", "exempted"] }, "exempted", "open"] },
detectedAt: { $ifNull: ["$detectedAt", now] },
```

## Synthetic company

`npm run seed` generates a company with [`src/synthetic/world.ts`](../src/synthetic/world.ts) and syncs it through the **real** sync engine, with one synthetic connector per app. Every value is a pure function of `(seed, index)`, so the same seed always gives the same company, and connectors page through a million grants without holding them in memory.

| Scale | People | Contractors | NHIs | Apps | Accounts | Grants |
|---|---|---|---|---|---|---|
| tiny (tests) | 300 | 15 | 80 | 8 | ~1.5k | ~2.5k |
| small | 4,000 | 60 | 1,000 | 30 | 23k | 39k |
| full | 40,000 | 500 | 10,000 | 200 | 611k | **1.08M** |

Injected anomalies (`ANOMALIES` in `world.ts`): 4% of people departed, half of whom keep their accounts; 8% of accounts dormant; 1% of accounts with another department's role; 4% of finance staff on both sides of the vendor/payment SoD policy; 3% of NHIs sharing a credential with a neighbour; 3% of NHIs with no owner; 20% of contractor accounts with a sensitive role.

The end-to-end test computes the exact number of SoD conflicts and shared credentials from the world itself, and checks that the risk engine finds exactly that many.

### Small-scale run (local, in-memory MongoDB)

```
seeded in 25.0 s { identities: 5060, accounts: 23112, entitlements: 317, grants: 39393 }
  dormant_access: 2521 findings in 999 ms
  orphaned_account: 541 findings in 259 ms
  peer_outlier: 280 findings in 1042 ms
  sod_conflict: 6 findings in 11 ms
  shared_credential: 36 findings in 85 ms
  sensitive_external: 43 findings in 22 ms
```

### Full-scale run (1.08M grants, local, in-memory MongoDB, MacBook)

| Rule | Findings | Time |
|---|---|---|
| `dormant_access` | 77,496 (73,403 low) | 30.8 s |
| `orphaned_account` | 15,581 | 6.2 s |
| `peer_outlier` | 6,782 | 26.4 s |
| `sod_conflict` | 84 | 0.05 s |
| `shared_credential` | 268 | 0.5 s |
| `sensitive_external` | 307 | 0.1 s |
| **Whole run** | 100,518 | **64.2 s** |

Seeding the full company through the sync engine took **47 minutes** (about 380 grants/s), with a peak of 984 MB of memory. Neither number has been profiled yet.

These timings are a **baseline**, not tuned. `dormant_access` and `peer_outlier` stream every grant, and they're the paths the Day-11 profiling work targets.

## Known limits

- `dormant_access` makes a finding even when every dormant grant is low-risk (2,341 of the 2,521 at small scale are `low`). The review queue sorts by severity, so these sink to the bottom, but a "skip low" setting may be better.
- Unlinked accounts (no identity: GitHub members without a Workspace email) are skipped by the peer and SoD rules. They'd need their own "unlinked account" finding.
- Peer comparison uses a single attribute (department). Job title or team would sharpen it.
