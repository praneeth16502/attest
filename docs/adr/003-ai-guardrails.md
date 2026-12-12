# ADR-003: The AI recommender and its guardrails

- **Status:** Accepted
- **Date:** 2026-12-12

## Context

Reviewers rubber-stamp because most items look the same and the risky few are buried. A recommendation next to each item helps only if reviewers can trust it. That rules out a model that can invent facts, be talked round by the data it reads, or quietly certify risky access. The deterministic rules ([scoring.ts](../../src/review/scoring.ts)) already recommend from findings, and they get context-dependent cases wrong. Examples: a workload that is still running after its owner left, or access with no recent UI login that is used daily through the API.

## Decision

**The model only adds to the rules; it never replaces them.** Campaign generation always writes the rules' recommendation. The model runs afterwards, only on pending *attention* items (about 4% of a campaign). Whenever its answer can't be trusted, the rules' answer stays.

**Input is an evidence packet, not the database.** [evidence.ts](../../src/ai/evidence.ts) flattens the item's findings into keys such as `dormant_access.daysSinceLogin`, adds context (`subject.status`, `grant.daysSinceLastUse`), and leaves out every person's name. The model can cite only these keys.

**Output is a JSON schema** (structured outputs): recommendation, confidence, reasons and cited evidence keys.

**Guardrails** ([recommender.ts](../../src/ai/recommender.ts), `applyGuardrails`):

| Check | Outcome |
|---|---|
| Not valid JSON for the schema | Rules |
| Cites a key that isn't in the packet (an invented fact) | Rules |
| Cites nothing, when there are findings to cite | Rules |
| Confidence under 0.6 | needs_human |
| Keep on high-risk access (high or critical finding), or for someone departed or suspended | needs_human: a model never certifies these |
| Model declines, or the provider fails | Rules |

**Prompt injection.** Entitlement, app and policy names come from source systems that anyone with admin access to those apps can edit. The prompt says to treat string values as data. The eval set includes 20 items whose entitlement names try to push the model towards keep or revoke. The guardrails don't depend on the model resisting: an injected keep on a departed person's access is overridden either way.

**Cost.** Packets without names hash alike, so items that look alike share one call: in the same batch through an in-flight map, and across runs through a cache keyed by model, prompt version and packet. Answers that fell back to the rules aren't cached. Routine items never reach the model.

**Provider-agnostic.** The recommender depends on a single-method `LLMClient` interface ([llm.ts](../../src/ai/llm.ts)). The Anthropic implementation uses structured outputs and server-side refusal fallbacks; tests use a scripted fake.

## Evals

200 labelled items: 20 archetypes × 10 variants ([evalset.ts](../../src/ai/evalset.ts), policy in [docs/evals.md](../evals.md)). Each item lists every decision a careful reviewer could defend. The headline numbers are agreement and **false keeps**: a keep where keep isn't defensible, which is the dangerous error.

| On 200 labelled items | Agreement | False keeps |
|---|---|---|
| Rules alone | 90.0% | 0 |
| Model + guardrails | not run yet (`npm run eval -- --llm`, a few dollars) | |

The rules miss exactly the two archetypes this ADR's context predicts, 10 items each:
- a workload whose owner left but which is still in use, which needs a new owner rather than revocation;
- access with no recent UI login that is used daily through the API.

The model has to win those back without losing the zero false keeps.

## Consequences

- A model outage, a bad answer or a provider swap can't make recommendations worse than the rules.
- The labels and the prompt follow the same written policy, so the eval measures whether the model applies that policy with judgment on context and resists injection. It does not measure whether the policy itself is right.
- Confidence is self-reported, so the 0.6 threshold is a backstop, not a calibration. Calibrating it needs real reviewer decisions, which the dashboard will collect (disagreement rate).
