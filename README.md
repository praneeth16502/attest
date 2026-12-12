# Attest

**Access reviews people can trust.** Attest syncs identities and entitlements from SaaS apps (people, service accounts and AI agents), finds risky access, and gives reviewers a keep / revoke / downscope recommendation with cited evidence. Reviewers then spend their time on the risky 10%, not on rubber-stamping the other 90%.

> 🚧 Work in progress. Days 1–2: skeleton, data model, CI.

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
| Sync engine + connectors (ADR-002) | ⏳ |
| Risk engine | ⏳ |
| Campaigns, routing, SoD exemptions | ⏳ |
| AI recommender + evals | ⏳ |
| 1M-grant benchmark | ⏳ |
| Dashboard | ⏳ |
