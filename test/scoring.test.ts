import { describe, expect, it } from "vitest";
import { priorityOf, riskScore, ruleRecommendation, type ItemFinding } from "../src/review/scoring.js";

const f = (type: ItemFinding["type"], severity: ItemFinding["severity"], evidence: Record<string, unknown> = {}): ItemFinding => ({
  type,
  severity,
  evidence,
});

describe("scoring", () => {
  it("lets the worst finding dominate, then entitlement risk breaks ties", () => {
    const critical = riskScore([f("sod_conflict", "critical")], "high", true);
    const high = riskScore([f("dormant_access", "high"), f("peer_outlier", "medium")], "critical", true);
    const none = riskScore([], "critical", true);
    expect(critical).toBeGreaterThan(high);
    expect(high).toBeGreaterThan(none);
    expect(riskScore([], "low", false)).toBe(0);
  });

  it("routes medium+ findings to attention, everything else to routine", () => {
    expect(priorityOf([f("dormant_access", "low")])).toBe("routine");
    expect(priorityOf([f("dormant_access", "low"), f("peer_outlier", "medium")])).toBe("attention");
    expect(priorityOf([])).toBe("routine");
  });

  it("recommends by the most decisive finding and cites real evidence keys", () => {
    expect(ruleRecommendation([f("dormant_access", "low", { basis: "login" }), f("orphaned_account", "high", { reason: "identity_departed" })])).toMatchObject({
      value: "revoke",
      citedEvidenceKeys: ["orphaned_account.reason"],
    });
    expect(ruleRecommendation([f("dormant_access", "medium", { basis: "usage" })]).citedEvidenceKeys).toContain("dormant_access.daysSinceLastUse");
    expect(ruleRecommendation([f("peer_outlier", "high")]).value).toBe("downscope");
    expect(ruleRecommendation([f("orphaned_account", "medium", { reason: "no_owner" })]).value).toBe("needs_human");
    expect(ruleRecommendation([])).toMatchObject({ value: "keep", citedEvidenceKeys: [], source: "rules" });
  });
});
