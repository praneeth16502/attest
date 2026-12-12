import type { FindingType, ItemRecommendation, RiskLevel, Severity } from "../db/collections.js";

/** What scoring needs from a finding attached to a review item. */
export interface ItemFinding {
  type: FindingType;
  severity: Severity;
  evidence: Record<string, unknown>;
}

const SEVERITY_POINTS: Record<Severity, number> = { low: 10, medium: 30, high: 60, critical: 100 };
const ENTITLEMENT_POINTS: Record<RiskLevel, number> = { low: 0, medium: 5, high: 10, critical: 20 };

/**
 * 0–~150. The worst finding dominates; extra findings, the entitlement's own
 * risk and sensitivity break ties. Items with a medium+ finding need attention;
 * the rest is routine access a reviewer can move through quickly.
 */
export function riskScore(findings: ItemFinding[], entitlementRisk: RiskLevel, sensitive: boolean): number {
  const worst = Math.max(0, ...findings.map((f) => SEVERITY_POINTS[f.severity]));
  const extra = Math.max(0, findings.length - 1) * 5;
  return worst + extra + ENTITLEMENT_POINTS[entitlementRisk] + (sensitive ? 5 : 0);
}

export const ATTENTION_THRESHOLD = SEVERITY_POINTS.medium;

export function priorityOf(findings: ItemFinding[]): "attention" | "routine" {
  return findings.some((f) => SEVERITY_POINTS[f.severity] >= ATTENTION_THRESHOLD) ? "attention" : "routine";
}

/**
 * Deterministic recommendation: the fallback the AI recommender must beat,
 * and what's used when it's unavailable or its answer fails validation.
 * Every reason cites evidence keys as `<findingType>.<key>`.
 */
export function ruleRecommendation(findings: ItemFinding[]): ItemRecommendation {
  const by = (t: FindingType) => findings.find((f) => f.type === t);
  const rec = (value: ItemRecommendation["value"], confidence: number, reasons: string[], keys: string[]): ItemRecommendation => ({
    value,
    confidence,
    reasons,
    citedEvidenceKeys: keys,
    source: "rules",
  });

  const orphan = by("orphaned_account");
  if (orphan && orphan.evidence.reason !== "no_owner") {
    return rec("revoke", 0.9, [`Access belongs to an identity whose ${orphan.evidence.reason === "identity_departed" || orphan.evidence.reason === "identity_suspended" ? "holder" : "owner"} is no longer active.`], [
      "orphaned_account.reason",
    ]);
  }
  const shared = by("shared_credential");
  if (shared) {
    return rec("revoke", 0.8, ["The credential is shared by several identities; issue one per workload, then revoke this."], [
      "shared_credential.credentialId",
      "shared_credential.identityCount",
    ]);
  }
  const sod = by("sod_conflict");
  if (sod) {
    return rec("revoke", 0.75, ["Holding both sides of a segregation-of-duties policy; keep only with a time-boxed exemption."], [
      "sod_conflict.policy",
      "sod_conflict.leftHeld",
      "sod_conflict.rightHeld",
    ]);
  }
  const dormant = by("dormant_access");
  if (dormant) {
    const key = dormant.evidence.basis === "login" ? "dormant_access.daysSinceLogin" : "dormant_access.daysSinceLastUse";
    return rec("revoke", 0.7, ["Unused for longer than the dormancy threshold."], [key, "dormant_access.thresholdDays"]);
  }
  const outlier = by("peer_outlier");
  if (outlier) {
    return rec("downscope", 0.6, ["Few peers in the same group hold this; a narrower role is likely enough."], [
      "peer_outlier.peerShare",
      "peer_outlier.peerGroup",
    ]);
  }
  const external = by("sensitive_external");
  if (external) {
    return rec("downscope", 0.6, ["An external account holds sensitive access."], ["sensitive_external.sensitiveEntitlements"]);
  }
  if (orphan) {
    return rec("needs_human", 0.4, ["Nobody owns this identity; find an owner before deciding."], ["orphaned_account.reason"]);
  }
  return rec("keep", 0.8, ["No risk findings for this access."], []);
}
