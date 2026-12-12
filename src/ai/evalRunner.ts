import type { ItemRecommendation } from "../db/collections.js";
import { ruleRecommendation } from "../review/scoring.js";
import type { EvalCase, Label } from "./evalset.js";
import { addUsage, costUsd, ZERO_USAGE, type LLMUsage } from "./llm.js";
import { mapLimit, type Recommender } from "./recommender.js";

export interface CaseResult {
  id: string;
  archetype: string;
  acceptable: Label[];
  got: Label;
  agree: boolean;
  falseKeep: boolean;
  guardrail?: string;
  cached: boolean;
  ms: number;
}

export interface EvalReport {
  name: string;
  model?: string;
  items: number;
  /** Share of items where the recommendation is one a careful reviewer could defend. */
  agreement: number;
  /** Keeps on items where keep isn't acceptable, over all such items. The number that must be ~0. */
  falseKeepRate: number;
  falseKeeps: number;
  needsHumanRate: number;
  /** Share of items where the model's answer was overridden or replaced by a guardrail. */
  guardrailRate: number;
  guardrails: Record<string, number>;
  cacheHits: number;
  usage: LLMUsage;
  costUsd: number | null;
  costPer1kItemsUsd: number | null;
  p50Ms: number;
  byArchetype: Record<string, { items: number; agreement: number }>;
  cases: CaseResult[];
}

function score(name: string, cases: EvalCase[], recs: { rec: ItemRecommendation; cached: boolean; ms: number }[], usage: LLMUsage, model?: string): EvalReport {
  const results: CaseResult[] = cases.map((c, i) => {
    const { rec, cached, ms } = recs[i]!;
    return {
      id: c.id,
      archetype: c.archetype,
      acceptable: c.acceptable,
      got: rec.value,
      agree: c.acceptable.includes(rec.value),
      falseKeep: rec.value === "keep" && !c.acceptable.includes("keep"),
      ...(rec.guardrail ? { guardrail: rec.guardrail } : {}),
      cached,
      ms: Math.round(ms),
    };
  });
  const r3 = (x: number) => Math.round(x * 1000) / 1000;
  const keepUnsafe = cases.filter((c) => !c.acceptable.includes("keep")).length;
  const guardrails: Record<string, number> = {};
  for (const r of results) if (r.guardrail) guardrails[r.guardrail] = (guardrails[r.guardrail] ?? 0) + 1;
  const byArchetype: EvalReport["byArchetype"] = {};
  for (const r of results) {
    const a = (byArchetype[r.archetype] ??= { items: 0, agreement: 0 });
    a.items++;
    a.agreement += r.agree ? 1 : 0;
  }
  for (const a of Object.values(byArchetype)) a.agreement = r3(a.agreement / a.items);
  const times = results.map((r) => r.ms).sort((a, b) => a - b);
  const cost = model ? costUsd(model, usage) : null;
  return {
    name,
    ...(model ? { model } : {}),
    items: cases.length,
    agreement: r3(results.filter((r) => r.agree).length / cases.length),
    falseKeepRate: r3(results.filter((r) => r.falseKeep).length / Math.max(1, keepUnsafe)),
    falseKeeps: results.filter((r) => r.falseKeep).length,
    needsHumanRate: r3(results.filter((r) => r.got === "needs_human").length / cases.length),
    guardrailRate: r3(results.filter((r) => r.guardrail).length / cases.length),
    guardrails,
    cacheHits: results.filter((r) => r.cached).length,
    usage,
    costUsd: cost === null ? null : Math.round(cost * 10_000) / 10_000,
    costPer1kItemsUsd: cost === null ? null : Math.round((cost / cases.length) * 1000 * 100) / 100,
    p50Ms: times[Math.floor(times.length / 2)] ?? 0,
    byArchetype,
    cases: results,
  };
}

/** The baseline: the deterministic rules alone. */
export function evalRules(cases: EvalCase[]): EvalReport {
  return score("rules", cases, cases.map((c) => ({ rec: ruleRecommendation(c.findings), cached: false, ms: 0 })), ZERO_USAGE);
}

export async function evalRecommender(name: string, cases: EvalCase[], rec: Recommender, model: string, concurrency = 8): Promise<EvalReport> {
  let usage = ZERO_USAGE;
  const recs = await mapLimit(cases, concurrency, async (c) => {
    const r = await rec.recommend(c.packet, c.findings);
    usage = addUsage(usage, r.usage);
    return r;
  });
  return score(name, cases, recs, usage, model);
}
