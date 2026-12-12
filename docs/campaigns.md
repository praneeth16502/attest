# Review campaigns

A campaign asks people to confirm that access is still needed. Attest generates one review item per live grant in scope, routes it to the right reviewer, puts the risky items first and measures whether reviewers are actually reviewing.

## Generation

`POST /campaigns` with an optional scope (apps, identity kinds) and a due date. For each live grant in scope Attest:

1. **Attaches open findings** from the risk engine (one query per batch of 1,000 grants, using a multikey index on `findings.grantIds`).
2. **Scores it.** The worst finding dominates (low 10, medium 30, high 60, critical 100). Extra findings, the entitlement's own risk level and sensitivity break ties.
3. **Sets a priority.** Items with a medium or worse finding are `attention`; everything else is `routine`.
4. **Recommends** keep / revoke / downscope / needs a human, from rules ([scoring.ts](../src/review/scoring.ts)). Every reason cites evidence keys such as `dormant_access.daysSinceLogin`. This is the baseline the AI recommender has to beat, and its fallback.
5. **Routes it** (below), and copies the display fields onto the item, so the reviewer's queue needs no joins.

Generation is idempotent: a unique index on `{campaignId, grantId}` makes a re-run skip items that already exist.

## Routing

| Whose access | Reviewer |
|---|---|
| A service account, bot or agent | Its owner, who knows what the workload needs |
| Anyone, in an app with an owner | The app owner |
| Otherwise | The person's manager |
| Nobody suitable | The campaign's fallback reviewer, or the unassigned queue |

A reviewer must be an active human and never the person whose access it is.

**Spotting a likely wrong approver.** When an item is reassigned, Attest checks the new reviewer and refuses the move (409, unless `force: true`) with the reasons:

- `self_review`: it's their own access
- `reviewer_inactive`: they've left or are suspended
- `no_relationship`: not the app owner, the person's manager or skip-level manager, or the NHI's owner, and with no account in the app themselves

A forced move keeps the warnings on the item, so they show up in the audit trail.

## Decisions

`POST /review-items/:id/decision`. Only the assigned reviewer can decide, and only once (a conditional update claims the item, so two concurrent decisions can't both win).

- **Revoke / downscope** creates a remediation task with a dry-run plan. Attest doesn't deprovision anything itself.
- **Keep an SoD conflict** needs an exemption to be clean: a reason of at least 10 characters and an expiry within 365 days. The finding becomes `exempted`, and the risk engine leaves it that way.
- **Exemptions expire.** Each risk run first expires exemptions past their date and reopens their findings, so the conflict comes back for review instead of staying accepted forever.
- Keeping an SoD conflict **without** an exemption is allowed but flagged, and the dashboard counts it.

## Review-quality metrics

`GET /campaigns/:id/metrics`:

| Metric | What it catches |
|---|---|
| Median seconds per decision | Measured from the reviewer first opening the item |
| Rubber-stamp rate | Share of keeps decided in under 3 s, or without opening the item |
| Disagreement rate | Share of decisions against a definite recommendation |
| SoD certified without exemption | Conflicts kept with no reason or expiry |
| Overdue items | Pending items after the due date |

## Numbers

A campaign over every grant in the small synthetic company (`npm run seed -- --scale small --memory --risk --campaign`, on a laptop):

| | |
|---|---|
| Items | 39,393, generated in 2.7 s |
| Attention items | 1,741 (4.4%) |
| Routed to app owner / manager / NHI owner / fallback | 30,431 / 7,090 / 1,396 / 476 |
| Reviewers | 946 |

So a reviewer's queue opens on the 4% that needs a look, and the other 96% is routine access with no findings.

## Known limits

- **One admin acts for every reviewer.** Sign-in is a single admin ([ADR-004](adr/004-deployment.md)), who picks a reviewer and decides as them through an `x-attest-user` header. Per-person SSO would make "who decided" the person themselves.
- **Generation runs in the request.** 2.8 s for 39k items is fine; 36 s for 1.08M ([benchmark.md](benchmark.md)) belongs on the queue.
- **One reviewer per item.** No multi-stage review (manager, then app owner) yet.
- **Metrics scan the campaign's decisions in memory.** Fine for one campaign; a precomputed rollup would be needed across many.
