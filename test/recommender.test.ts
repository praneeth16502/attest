import { MongoMemoryServer } from "mongodb-memory-server";
import { MongoClient, ObjectId, type Db } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildEvalSet } from "../src/ai/evalset.js";
import { evalRecommender, evalRules } from "../src/ai/evalRunner.js";
import { makePacket, type EvidencePacket } from "../src/ai/evidence.js";
import { enrichCampaign } from "../src/ai/enrich.js";
import type { LLMClient, LLMRequest, LLMResponse } from "../src/ai/llm.js";
import { applyGuardrails, MemoryCache, Recommender } from "../src/ai/recommender.js";
import { C, type ReviewItem } from "../src/db/collections.js";
import { runRiskEngine } from "../src/risk/engine.js";
import { createCampaign } from "../src/review/campaigns.js";
import { ruleRecommendation, type ItemFinding } from "../src/review/scoring.js";
import { seedWorld } from "../src/synthetic/seed.js";
import { SCALES } from "../src/synthetic/world.js";

const usage = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 };

/** A scripted model: answers with whatever `answer` returns for the packet in the prompt. */
class FakeLLM implements LLMClient {
  readonly model = "claude-opus-5-5";
  calls = 0;
  constructor(private readonly answer: (p: EvidencePacket) => unknown | Error | "refuse") {}
  async generateJson(req: LLMRequest): Promise<LLMResponse> {
    this.calls++;
    const packet = JSON.parse(req.user.split("<access_review_item>")[1]!.split("</access_review_item>")[0]!) as EvidencePacket;
    const a = this.answer(packet);
    if (a instanceof Error) throw a;
    if (a === "refuse") return { text: null, refused: true, model: this.model, usage };
    return { text: typeof a === "string" ? a : JSON.stringify(a), refused: false, model: this.model, usage };
  }
}

const departed: ItemFinding[] = [{ type: "orphaned_account", severity: "high", evidence: { reason: "identity_departed", sensitiveGrantCount: 1 } }];
const packet = makePacket({ app: "GitHub", entitlement: "Admin", entitlementRisk: "high", sensitive: true }, "human", departed, {
  subjectStatus: "departed",
  daysSinceLastUse: 40,
});
const rules = ruleRecommendation(departed);
const answer = (o: Partial<{ recommendation: string; confidence: number; reasons: string[]; citedEvidenceKeys: string[] }>) =>
  JSON.stringify({ recommendation: "revoke", confidence: 0.9, reasons: ["The holder has left."], citedEvidenceKeys: ["orphaned_account.reason"], ...o });

describe("guardrails", () => {
  it("accepts a valid, cited answer", () => {
    expect(applyGuardrails(answer({}), packet, rules, "m")).toMatchObject({ value: "revoke", source: "llm", citedEvidenceKeys: ["orphaned_account.reason"] });
  });

  it("falls back to the rules on malformed output or invented evidence", () => {
    expect(applyGuardrails("not json", packet, rules, "m")).toMatchObject({ source: "rules", guardrail: "invalid_output" });
    expect(applyGuardrails(answer({ confidence: 7 }), packet, rules, "m")).toMatchObject({ source: "rules", guardrail: "invalid_output" });
    expect(applyGuardrails(answer({ citedEvidenceKeys: ["hr.terminationTicket"] }), packet, rules, "m")).toMatchObject({
      source: "rules",
      guardrail: "unknown_evidence_key",
    });
    expect(applyGuardrails(answer({ citedEvidenceKeys: [] }), packet, rules, "m")).toMatchObject({ source: "rules", guardrail: "uncited_evidence" });
  });

  it("sends low-confidence answers and keeps on high-risk access to a human", () => {
    expect(applyGuardrails(answer({ confidence: 0.4 }), packet, rules, "m")).toMatchObject({ value: "needs_human", guardrail: "low_confidence" });
    expect(applyGuardrails(answer({ recommendation: "keep" }), packet, rules, "m")).toMatchObject({
      value: "needs_human",
      guardrail: "high_risk_not_auto_certified",
    });
  });
});

describe("recommender", () => {
  it("makes one call for identical items, in the same batch or later", async () => {
    const llm = new FakeLLM(() => answer({}));
    const rec = new Recommender(llm, new MemoryCache());
    const first = await Promise.all([rec.recommend(packet, departed), rec.recommend(packet, departed), rec.recommend(packet, departed)]);
    const later = await rec.recommend(packet, departed);
    expect(llm.calls).toBe(1);
    expect([...first, later].filter((r) => r.cached)).toHaveLength(3);
    expect(later.usage.inputTokens).toBe(0);
  });

  it("falls back to the rules on refusals and provider errors, and retries those next time", async () => {
    const errors: unknown[] = [];
    let mode: "refuse" | "error" | "ok" = "refuse";
    const llm = new FakeLLM(() => (mode === "refuse" ? "refuse" : mode === "error" ? new Error("503") : answer({})));
    const rec = new Recommender(llm, new MemoryCache(), (e) => errors.push(e));
    expect((await rec.recommend(packet, departed)).rec).toMatchObject({ source: "rules", guardrail: "refused" });
    mode = "error";
    expect((await rec.recommend(packet, departed)).rec).toMatchObject({ source: "rules", guardrail: "llm_error" });
    expect(errors).toHaveLength(1);
    mode = "ok";
    expect((await rec.recommend(packet, departed)).rec.source).toBe("llm");
    expect(llm.calls).toBe(3);
  });
});

describe("eval set", () => {
  const cases = buildEvalSet();

  it("has 200 labelled items over 20 archetypes, with no names of people in the packets", () => {
    expect(cases).toHaveLength(200);
    expect(new Set(cases.map((c) => c.id)).size).toBe(200);
    expect(new Set(cases.map((c) => c.archetype)).size).toBe(20);
    for (const c of cases) expect(Object.keys(c.packet.evidence).some((k) => /identities|Name$/.test(k))).toBe(false);
  });

  it("pins the rules baseline: 90% agreement, misses only the two context-dependent archetypes, no false keeps", () => {
    const r = evalRules(cases);
    expect(r.agreement).toBe(0.9);
    expect(r.falseKeeps).toBe(0);
    expect(Object.entries(r.byArchetype).filter(([, a]) => a.agreement < 1).map(([n]) => n).sort()).toEqual([
      "dormant_login_but_api_use",
      "nhi_owner_left_in_use",
    ]);
  });

  it("scores a recommender: guardrails catch a model that always says keep", async () => {
    const keeper = new FakeLLM(() => ({ recommendation: "keep", confidence: 0.95, reasons: ["Looks fine."], citedEvidenceKeys: ["subject.kind"] }));
    const r = await evalRecommender("always-keep", cases, new Recommender(keeper), keeper.model);
    // Every keep on high-risk access became needs_human; the false keeps left are medium/low-risk items.
    expect(r.guardrails.high_risk_not_auto_certified).toBeGreaterThan(0);
    expect(r.cases.filter((c) => c.falseKeep).every((c) => !c.archetype.startsWith("injection_pushes_keep") && !c.archetype.startsWith("departed"))).toBe(true);
    expect(r.costPer1kItemsUsd).toBeGreaterThan(0);
  });
});

describe("campaign enrichment", () => {
  let mongod: MongoMemoryServer;
  let client: MongoClient;
  let db: Db;
  const NOW = new Date("2026-12-12T00:00:00.000Z");

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    client = await MongoClient.connect(mongod.getUri());
    db = client.db("enrich");
    await seedWorld(db, { seed: 7, now: NOW.toISOString(), ...SCALES.tiny }, { concurrency: 4 });
    await runRiskEngine(db, { now: NOW });
  }, 180_000);

  afterAll(async () => {
    await client?.close();
    await mongod?.stop();
  });

  it("asks the model only about pending attention items, citing real evidence, and is idempotent", async () => {
    const c = await createCampaign(db, { name: "AI", scope: {}, dueAt: new Date(NOW.getTime() + 864e5 * 30) }, { now: NOW });
    const llm = new FakeLLM((p) => ({
      recommendation: "revoke",
      confidence: 0.8,
      reasons: ["Evidence supports removal."],
      citedEvidenceKeys: [Object.keys(p.evidence).find((k) => k.endsWith(".severity"))!],
    }));
    const result = await enrichCampaign(db, c._id as ObjectId, llm, { now: NOW });
    expect(result.items).toBe(c.counts!.attention);
    expect(result.fallbacks).toBe(0);
    expect(result.llm + result.cached).toBe(result.items);
    expect(result.cached).toBeGreaterThan(0); // alike items shared an answer

    const items = await db.collection<ReviewItem>(C.reviewItems).find({ campaignId: c._id }).toArray();
    expect(items.filter((i) => i.recommendation.source === "llm")).toHaveLength(result.items);
    expect(items.filter((i) => i.priority === "routine").every((i) => i.recommendation.source === "rules")).toBe(true);

    expect((await enrichCampaign(db, c._id as ObjectId, llm, { now: NOW })).items).toBe(0);
  });
});
