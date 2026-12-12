# Attest

**Access reviews people can trust.** Attest syncs identities and entitlements from SaaS apps (people, service accounts and AI agents), finds risky access, and gives reviewers a keep / revoke / downscope recommendation with cited evidence. Reviewers then spend their time on the risky 10%, not on rubber-stamping the other 90%.

> 🚧 Work in progress. Done so far: data model, sync engine, GitHub / Google Workspace / Slack connectors, synthetic 1M-grant company, risk engine.

## Try it in one command

No Docker or database needed: this seeds a synthetic company into a throwaway in-memory MongoDB and runs the risk engine.

```bash
npm install
npm run seed -- --scale small --memory --risk
```

## The problem

- Quarterly access reviews hand reviewers thousands of lines, so they approve all of them.
- Segregation-of-duties (SoD) conflicts get certified, and requests go to the wrong approver.
- Service accounts, bots and AI agents now outnumber people in many orgs, and almost nobody reviews their access.

## Architecture

```
Connectors (GitHub / Google Workspace / Slack / synthetic)
   └─▶ Sync engine (BullMQ: one job per connector × resource × page)
         └─▶ Normaliser ─▶ identities · accounts · entitlements · grants (MongoDB)
               └─▶ Risk engine (deterministic rules) ─▶ findings + evidence
                     └─▶ Review engine ◀─▶ AI recommender (LLM + rule fallback)
                           └─▶ REST API (Fastify) ─▶ React dashboard
```

## Data model

See [ADR-001](docs/adr/001-data-model.md). In short: `grants` is a separate, high-volume collection that copies `identityId` and `appId` from its account so the hot queries need no `$lookup`. Sync is idempotent through natural keys and a `sourceHash`, and deletes are tombstones.

## Sync engine

See [ADR-002](docs/adr/002-sync-engine.md). One BullMQ job per (connector, resource, page), with phases so grants only sync once the accounts and entitlements they reference exist. Writes are idempotent upserts with hash-based skipping. A provider's `Retry-After` pauses only that connector's queue, and deletions are tombstoned only after a complete full sync.

### What each connector actually provides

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

### Run a sync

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

## Risk engine

Six deterministic rules: dormant access, orphaned accounts (including NHIs whose owner left), over-privilege compared with peers, SoD conflicts, shared credentials, and sensitive access held by external accounts. Each finding stores keyed evidence, which the AI recommender can cite but not invent. Details, evidence keys and the synthetic company's anomaly rates are in [docs/risk-engine.md](docs/risk-engine.md).

## Run locally

Needs Docker, plus Node 22 for development.

```bash
docker compose up --build
curl localhost:3000/readyz
```

Development without the API container:

```bash
docker compose up -d mongo redis
cp .env.example .env
npm install
npm run dev
npm test
```

## Status

| Area | State |
|---|---|
| Skeleton, CI, Docker Compose | ✅ |
| Data model + indexes (ADR-001) | ✅ |
| Sync engine + GitHub connector (ADR-002) | ✅ |
| Google Workspace + Slack connectors | ✅ |
| Synthetic company: 1.08M grants, seeded through the real sync engine | ✅ |
| Risk engine: 6 rules, finding lifecycle | ✅ |
| Campaigns, routing, SoD exemptions | ⏳ |
| AI recommender + evals | ⏳ |
| 1M-grant benchmark | ⏳ |
| Dashboard | ⏳ |
