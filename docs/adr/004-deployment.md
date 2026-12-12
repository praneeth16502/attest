# ADR-004: Deployment, sign-in and observability

- **Status:** Accepted, for the hosted demo. "For production" below lists what changes when real customer data is involved.
- **Date:** 2026-12-12

## Context

The demo has to be reachable by someone with a link, over HTTPS, behind a sign-in, with traces and metrics that show what it's doing. It also has to cost little enough to leave running for weeks, since the only budget is mine. Its data is synthetic and rebuilt nightly, so losing it costs nothing.

## Decision

**One instance, four containers.** A t3.small runs the API, MongoDB, Redis and the AWS Distro for OpenTelemetry collector under Docker Compose ([infra/host](../../infra/host)). The VPC has public subnets only, so there's no NAT gateway, and there's no load balancer and no managed database. Those three are most of the cost of the obvious ECS + DocumentDB/Atlas + ElastiCache shape, and they buy availability a demo doesn't need.

**CloudFront for HTTPS and the edge.** The distribution gives a `*.cloudfront.net` address with a certificate, so no domain or ACM setup is needed. The instance's security group admits port 80 only from CloudFront's origin-facing prefix list, looked up at deploy time. Hashed dashboard bundles are cached at the edge; the API and the app shell are never cached.

**No SSH.** The instance has no key pair and no port 22. Shell access and deploys go through SSM: Session Manager, and Run Command from the deploy workflow.

**Secrets in SSM Parameter Store.** The admin password hash and session secret are SecureStrings, read on start into a root-only file. They're never in the image, the template or the repository.

**Deploys from GitHub Actions through OIDC.** A role that only `main` of this repository can assume pushes to ECR and runs `deploy.sh <sha>` on the instance. There are no long-lived AWS keys anywhere. The workflow is manual, because the account is paid.

**Nightly jobs as systemd timers.** The risk run is at 02:00 UTC. The demo reset at 04:00 rebuilds the company, findings and campaign, so every visitor starts from the same state whatever the last one decided. Both run in the same image as one-off containers (`dist/jobs.js`).

**Sign-in: a single admin** ([src/auth.ts](../../src/auth.ts)), as the plan allows:
- an scrypt password hash;
- a stateless session token signed with HMAC-SHA256 in an `HttpOnly; SameSite=Strict; Secure` cookie, expiring after 12 hours;
- ten failed attempts per client address per 15 minutes.

The signed-in admin picks a reviewer and decides on their behalf, and decisions record that reviewer. `SameSite=Strict` is the CSRF defence: no other site can make the browser send the cookie. Production config refuses to start without sign-in configured.

Behind CloudFront, the client address is the last `X-Forwarded-For` entry. Fastify won't trust a bare hop count because it can't vouch for the peer, so the app passes an explicit trust function, which is safe only because the security group already guarantees the peer is CloudFront.

**Observability through OpenTelemetry, exported to AWS:**
- Traces: one span per request, a Fastify span per route, and a child span per MongoDB command and Redis call, plus the app's own spans (`risk.run` with a `risk.rule` child per rule, and `campaign.generate`). They go to X-Ray.
- Metrics: the app's own business metrics (`attest.*`: risk run time, findings per rule, items generated, decisions by type, sign-ins by outcome) go to CloudWatch through EMF.
- Logs: containers log to CloudWatch Logs, kept two weeks.
- Telemetry is a preload (`node --import ./dist/telemetry.js`) that does nothing unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Tests and the local demo pay nothing, and the same code exports to a local Jaeger (`docker compose --profile observability`).
- MongoDB spans carry query shapes, never values, because grants and identities are personal data.
- Health probes are excluded.

## Cost

AWS on-demand list prices for us-east-1 at the time of writing; check current pricing before relying on these.

| Item | Per month |
|---|---|
| t3.small instance, always on | ~$15.20 |
| 20 GB gp3 volume | ~$1.60 |
| Public IPv4 address | ~$3.65 |
| CloudFront (always-free tier: 1 TB, 10M requests) | $0 |
| X-Ray (free tier: 100k traces) | $0 at demo traffic |
| CloudWatch: ~20 custom metric series, plus logs | ~$6–7 |
| ECR, SSM parameters, the VPC, one budget | <$0.50 |
| **Total** | **~$27** |

A budget alert (`-c alertEmail=…`) emails at 50% and 90% of $30 a month by default. `npm run destroy` in `infra/` removes everything. Stopping the instance cuts the bill to about $5 a month (the volume and the address).

## For production

What I'd change before real customer data goes in:
- **Data:** managed MongoDB (Atlas or DocumentDB) with backups and point-in-time restore, instead of a container on one volume.
- **Availability:** ECS Fargate across two availability zones behind an ALB.
- **Network:** private subnets with VPC endpoints or a NAT gateway.
- **Sign-in and roles:** SSO (OIDC/SAML) with per-person identities instead of one shared admin, so "who decided" is the person, not the admin acting for them, and an auditor role that can read but not decide.
- **Shared state:** a shared store for login rate limits.
- **Edge:** WAF on the CloudFront distribution.
- **Release safety:** blue/green deploys.

## Consequences

- One instance is one failure domain. A reboot is a minute of downtime, and a lost volume loses the demo's data until the 04:00 reset, or the next deploy, rebuilds it.
- Changing the host files replaces the instance (`userDataCausesReplacement`), which is simple and acceptable only because the data is disposable.
- The deployed stack hasn't been exercised by CI: CI builds and smoke-tests the image and synthesizes the template, but only a real deploy proves the instance boots and the collector exports.
