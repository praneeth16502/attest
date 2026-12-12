# Attest

**Access reviews people can trust.** Attest syncs identities and entitlements from SaaS apps (people, service accounts and AI agents), finds risky access, and gives reviewers a keep / revoke / downscope recommendation with cited evidence. Reviewers then spend their time on the few percent of access that is risky, not on rubber-stamping the rest.

<img alt="Walkthrough of the reviewer dashboard: a queue sorted riskiest first; hovering a citation lights up the evidence row it rests on; R revokes and creates a remediation task; keeping a segregation-of-duties conflict asks for a reason and an end date; reassigning to an unrelated person is flagged; campaign health; remediation tasks" src="docs/img/walkthrough.gif" width="880">

<sub>Recorded from a real run of `npm run demo` by [scripts/capture.ts](scripts/capture.ts). Synthetic company; every name is made up.</sub>

### Narrated demo (1 min 43 s)

<video src="https://github.com/praneeth16502/attest/raw/main/docs/video/attest-demo.mp4" poster="docs/img/demo-video-poster.jpg" controls width="880"></video>

<a href="docs/video/attest-demo.mp4"><img alt="Narrated demo video: the reviewer dashboard with a revoke recommendation and its cited evidence. Click to play." src="docs/img/demo-video-poster.jpg" width="880"></a>

<sub>Sound on. Recorded frame by frame from a real run by [scripts/video.ts](scripts/video.ts) and encoded with [scripts/video/encode.swift](scripts/video/encode.swift).</sub>

## Try it in one command

No Docker or database needed. This seeds a synthetic company of 4,000 people into a throwaway in-memory MongoDB, runs the risk engine, generates a review campaign over all 39k grants and opens the dashboard at http://localhost:3000.

```bash
npm install
npm run demo
```

Prefer a terminal? `npm run seed -- --scale small --memory --risk --campaign` does the same without the dashboard. A real run, replayed (long waits shortened; the timestamps on the right are real):

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/demo-dark.svg">
  <img alt="Terminal replay of the one-command demo: seeding 39,393 grants, running six risk rules, generating a campaign" src="docs/img/demo-light.svg" width="880">
</picture>

## The problem

- Quarterly access reviews hand reviewers thousands of lines, so they approve all of them.
- Segregation-of-duties (SoD) conflicts get certified, and requests go to the wrong approver.
- Service accounts, bots and AI agents now outnumber people in many orgs, and almost nobody reviews their access.

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/architecture-dark.svg">
  <img alt="Connectors feed a sync engine into an access graph in MongoDB; a risk engine finds risky access; campaigns route sorted reviews to reviewers, with an AI recommender on items needing attention" src="docs/img/architecture-light.svg" width="880">
</picture>

## Results

Every number here is measured, not typed in: `npm run report` and `npm run bench` re-measure them, and `npm run charts` redraws the images from the results.

### Reviewers see the risky few first

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/hero-dark.svg">
  <img alt="1,741 of 39,393 grants (4.4%) need a careful look and come first; 37,652 are routine. Routed to 946 reviewers, generated in 2.8 seconds" src="docs/img/hero-light.svg" width="880">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/findings-dark.svg">
  <img alt="3,427 risk findings in 2.5 seconds, 337 of them high or critical, by rule and severity" src="docs/img/findings-light.svg" width="880">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/routing-dark.svg">
  <img alt="99% of review items go to someone who knows the access: the workload's owner 3.5%, the app's owner 77.2%, the person's manager 18.0%, fallback queue 1.2%" src="docs/img/routing-light.svg" width="880">
</picture>

<details><summary>As a table</summary>

| Campaign (39,393 items) | Items |
|---|---|
| Routed to the app owner | 30,431 |
| Routed to the manager | 7,090 |
| Routed to the NHI's owner | 1,396 |
| Fallback queue | 476 |
| Need attention | 1,741 (4.4%) |

</details>

### Scale: 1.08M grants, profiled and fixed

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/benchmark-dark.svg">
  <img alt="Profiled at 1.08 million grants: the nightly risk run went from 45.6 s to 7.3 s, campaign generation from 57.1 s to 36.2 s, the reviewer list from 2.0 s to 35 ms and campaign metrics from 2.3 s to 33 ms at p95; the reviewer queue stayed at 20 ms" src="docs/img/benchmark-light.svg" width="880">
</picture>

| Path (1.08M grants) | Before p95 | After p95 | Fix |
|---|---|---|---|
| Risk run, nightly re-run | 45.6 s | 7.3 s | Skip writes for unchanged findings; rules run concurrently; peer grouping in MongoDB |
| Campaign generation (1.08M items) | 57.1 s | 36.2 s | Parallel `_id`-range workers, inserts overlap reads |
| Reviewer list | 1,965 ms | 35 ms | Per-reviewer counters, kept current with `$inc` |
| Campaign metrics | 2,254 ms | 33 ms | Same counters, summed server-side |
| Reviewer queue page | 19.6 ms | 19.5 ms | None: one index scan, 51 keys for 51 results |

Risk and campaign times are medians of runs, not p95.

What was slow and why, with profiles and `explain()` output: [docs/benchmark.md](docs/benchmark.md). All 100,518 findings were checked byte-identical before and after.

### AI recommender eval

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/evals-dark.svg">
  <img alt="Recommender eval: the rules agree on 90% of 200 labelled items with no false keeps, and miss two context-dependent archetypes; the model run is pending" src="docs/img/evals-light.svg" width="880">
</picture>

| On 200 labelled items | Agreement | False keeps |
|---|---|---|
| Rules | 90.0% | 0 |
| Model | pending: `npm run eval -- --llm` | |

Labelling policy and limits: [docs/evals.md](docs/evals.md).

## How it works

### Data model

See [ADR-001](docs/adr/001-data-model.md). In short: `grants` is a separate, high-volume collection that copies `identityId` and `appId` from its account so the hot queries need no `$lookup`. Sync is idempotent through natural keys and a `sourceHash`, and deletes are tombstones.

### Sync engine

See [ADR-002](docs/adr/002-sync-engine.md). One BullMQ job per (connector, resource, page), with phases so grants only sync once the accounts and entitlements they reference exist. Writes are idempotent upserts with hash-based skipping. A provider's `Retry-After` pauses only that connector's queue, and deletions are tombstoned only after a complete full sync.

#### What each connector actually provides

| | GitHub | Google Workspace | Slack | Synthetic |
|---|---|---|---|---|
| Users | ✅ members + outside collaborators | ✅ | ✅ incl. guests | ✅ |
| Non-human identities | ✅ App installations | ✅ third-party OAuth apps | ✅ bot users | ✅ |
| Email (identity linking) | ❌ hidden by GitHub | ✅ | ✅ | ✅ |
| Department, manager | ❌ | ✅ (source of truth) | ❌ | ✅ |
| Last login | ❌ Enterprise audit log | ✅ | ❌ paid plan | ✅ |
| Per-grant last used | ❌ Enterprise audit log | ❌ Reports API, later | ❌ | ✅ |
| NHI owner | ❌ not in the API | ❌ | ❌ Enterprise Grid | ✅ |

Details and the reasons behind each ❌ are in [ADR-002](docs/adr/002-sync-engine.md#what-each-connector-cant-see).

Findings that need data a source doesn't have (e.g. dormant access on GitHub) come from the synthetic connector in the demo, and the README says so wherever it matters.

#### Run a sync

Needs MongoDB and Redis (`docker compose up -d mongo redis`, or the free tiers of Atlas and Redis Cloud in `.env`).

```bash
GITHUB_TOKEN=...                                   npm run sync -- github --org <org>
GOOGLE_SERVICE_ACCOUNT_FILE=./key.json             npm run sync -- google_workspace --admin-email <admin@domain>
SLACK_BOT_TOKEN=xoxb-...                           npm run sync -- slack --workspace <name>
```

- **GitHub:** a token with `read:org`. An org owner's token also sees outside collaborators and App installations.
- **Google Workspace:** a service account with domain-wide delegation for the scopes in [`googleWorkspace.ts`](src/connectors/googleWorkspace.ts), impersonating an admin.
- **Slack:** a bot token with `users:read`, `users:read.email`, `usergroups:read` and `groups:read`.

Sync Google Workspace first if you can: it's the source of truth for people, and it links everyone's other accounts by email.

### Risk engine

Six deterministic rules: dormant access, orphaned accounts (including NHIs whose owner left), over-privilege compared with peers, SoD conflicts, shared credentials, and sensitive access held by external accounts. Each finding stores keyed evidence, which the AI recommender can cite but not invent. Details, evidence keys and the synthetic company's anomaly rates are in [docs/risk-engine.md](docs/risk-engine.md).

### Review campaigns

A campaign turns every grant in scope into a review item: scored from its findings, given a rule-based recommendation with cited evidence, and routed to the NHI's owner, the app owner or the person's manager. Reviewers see the riskiest items first; in the small synthetic company that's 4.4% of 39k items. Reassigning to someone with no relationship to the person or the app is refused as a likely wrong approver. Keeping an SoD conflict needs a reason and an expiry, and the finding reopens when the exemption expires. Each campaign reports its rubber-stamp rate. Details: [docs/campaigns.md](docs/campaigns.md).

### Reviewer dashboard

A three-pane workbench: the reviewer's queue sorted riskiest first, the item with its evidence, and a decision bar driven from the keyboard (↑/↓ to move; K keep, R revoke, D downscope). Every fact the recommendation relies on is marked in the evidence it came from; pointing at a citation lights up its row, so a reviewer can check a claim in a second instead of trusting it.

Keeping a segregation-of-duties conflict takes a reason and an end date. Revokes and downscopes become dry-run remediation tasks. Campaign health shows whether the review is being done properly: rubber-stamp rate, disagreement with the recommendation, conflicts kept without an exemption.

<img alt="An item with a segregation-of-duties conflict: the recommendation cites the policy and both conflicting permissions, and each cited row is marked in the evidence" src="docs/img/sod-conflict.png" width="880">

React and Vite, served by the same Fastify app under `/api`. Deployed, it sits behind a single admin sign-in: an scrypt password hash, and a signed `HttpOnly; SameSite=Strict` session cookie with attempt limiting. The admin picks whom to review as, and decisions are recorded as that reviewer's. Locally, `npm run demo` stays open; `npm run demo -- --password '…'` turns sign-in on.

### AI recommender

On the items that need attention, a model replaces the rule-based recommendation with one that weighs context. For example: a bot whose owner left but which still runs needs a new owner, not revocation. Guardrails keep it honest:

- It may cite only evidence keys that exist; anything else falls back to the rules.
- Confidence under 0.6 becomes "needs a human".
- It never says keep on high-risk access, or for someone who has left.
- Text from source apps is treated as data. The eval includes items whose entitlement names try to inject instructions.

Items that look alike share one call. The model sits behind a provider-agnostic `LLMClient` interface. Details: [ADR-003](docs/adr/003-ai-guardrails.md).

### Deployment and observability

The demo runs on AWS as one instance behind CloudFront, defined in CDK ([infra/](infra/)) and deployed from GitHub Actions through OIDC, with no stored keys. MongoDB, Redis and the API run in containers next to an OpenTelemetry collector. Shell access is through Session Manager, with no SSH. Nightly timers run the risk engine and reset the demo, so every visitor gets a clean campaign. It costs about $27 a month at list price, with a budget alert.

OpenTelemetry traces each request from the Fastify route down to every MongoDB command, plus the risk run per rule and campaign generation, into X-Ray. The `attest.*` business metrics go to CloudWatch: findings per rule, decisions by type, sign-ins by outcome. Telemetry is off unless an OTLP endpoint is set, and locally `docker compose --profile observability` shows the same traces in Jaeger.

Why this shape and what changes for production: [ADR-004](docs/adr/004-deployment.md). Setup: [docs/deploy.md](docs/deploy.md).

## Run locally

With Docker: the API serves the dashboard at http://localhost:3000, and a small synthetic company takes about a minute to seed.

```bash
docker compose up --build -d
npm install
npm run seed -- --scale small --risk --campaign
```

Without Docker, `npm run demo` (above) does everything in memory. For development:

```bash
docker compose up -d mongo redis
cp .env.example .env
npm run dev     # API with reload
npm run web     # dashboard with hot reload; proxies /api to port 3000
npm test
```

All decisions are written up as ADRs: [data model](docs/adr/001-data-model.md), [sync engine](docs/adr/002-sync-engine.md), [AI guardrails](docs/adr/003-ai-guardrails.md), [deployment](docs/adr/004-deployment.md).

## Trade-offs, and what I'd do next

**Trade-offs I made on purpose**

- **MongoDB, not a graph database.** The questions a review asks are one or two hops: who holds this role, what does this person hold. Copying `identityId` and `appId` onto each grant answers them from indexes, with no joins. Transitive access (groups in groups, inherited roles) is the case a graph store wins, and it isn't modelled yet.
- **Rules decide, the model advises.** Six deterministic rules produce every finding, and every recommendation has a rule-based answer. The model only sees the ~4% of items that need attention, and anything it can't back with real evidence falls back to the rules. That's slower to improve than letting a model loose, but it's testable and it can't certify risky access on its own.
- **Scheduled pull syncs, not events.** They work against every API and recover from anything with the next full sync. The cost is freshness: a departed person's access is found at the next sync, not within seconds.
- **Synthetic data where APIs are silent.** GitHub hides emails and last use; no API here exposes who owns a bot. The synthetic connector fills those in so every rule can be shown, and the connector table above says what a real org would actually provide.
- **Counters instead of counting.** The dashboard's totals are kept with `$inc` and no transactions, so a crash can leave one off by one until a rebuild. That's fine for a progress bar, and decisions themselves are written per item.
- **A demo-sized deployment.** One instance behind CloudFront at about $27 a month. [ADR-004](docs/adr/004-deployment.md) lists what changes for real customer data.

**What I'd do next**

- **A connector SDK:** each connector declared as resources, pagination, rate limits and a mapping, with contract tests replayed from recorded API responses, so a new app is a mapping file rather than new sync code.
- **Event-driven sync:** GitHub org webhooks, Slack events and Google push notifications for near-real-time offboarding findings, with full syncs kept as reconciliation.
- **Graph queries:** nested groups and inherited roles through `$graphLookup` or a graph projection, so "who can reach production" includes access held indirectly.
- **Multi-tenancy:** `tenantId` first in every document and compound index, per-tenant queues and rate limits, per-tenant encryption keys.
- **SSO with per-person reviewers,** replacing the single admin who reviews on someone's behalf.
- **Closing the loop:** applying approved revokes through the connectors' write scopes, behind a second approval.

**Not done yet**

- The model's eval numbers: the run costs a few dollars and hasn't been made, so only the rules' numbers are shown.
- The hosted demo: the infrastructure is code, synthesized and smoke-tested in CI, but not deployed.
