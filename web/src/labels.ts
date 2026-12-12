import type { RecValue, Severity } from "./api";

export const FINDING: Record<string, string> = {
  dormant_access: "Unused access",
  orphaned_account: "No active owner",
  peer_outlier: "Unusual for their team",
  sod_conflict: "Segregation-of-duties conflict",
  shared_credential: "Shared credential",
  sensitive_external: "External with sensitive access",
};

export const FINDING_HINT: Record<string, string> = {
  dormant_access: "Nobody has used this in longer than the dormancy threshold.",
  orphaned_account: "The person has left, or the workload has no active owner.",
  peer_outlier: "Few people in the same group hold this.",
  sod_conflict: "Holds both sides of a policy that should be split between two people.",
  shared_credential: "Several identities use one credential, so actions can't be attributed.",
  sensitive_external: "A contractor or guest account holds sensitive access.",
};

const KEY: Record<string, string> = {
  basis: "Measured by",
  thresholdDays: "Dormancy threshold",
  daysSinceLogin: "Days since last login",
  daysSinceLastUse: "Days since last use",
  dormantGrantCount: "Unused grants on this account",
  dormantEntitlements: "Unused roles",
  sensitiveDormantCount: "Sensitive among them",
  reason: "Why",
  identityStatus: "Holder status",
  ownerStatus: "Owner status",
  grantCount: "Grants on this account",
  sensitiveGrantCount: "Sensitive grants",
  entitlements: "Roles",
  entitlement: "Role",
  entitlementRisk: "Role risk",
  sensitive: "Sensitive",
  peerGroup: "Compared with",
  peersWithAppAccess: "Peers using this app",
  peersWithEntitlement: "Peers with this role",
  peerShare: "Share of peers with it",
  thresholdShare: "Flagged below",
  policy: "Policy",
  policySeverity: "Policy severity",
  leftHeld: "Holds (side A)",
  rightHeld: "Holds (side B)",
  credentialId: "Credential",
  accountCount: "Accounts using it",
  identityCount: "Identities using it",
  identities: "Who",
  external: "External account",
  sensitiveEntitlements: "Sensitive roles",
  account: "Account",
  app: "App",
};

const REASON: Record<string, string> = {
  identity_departed: "The holder has left",
  identity_suspended: "The holder is suspended",
  owner_departed: "The workload's owner has left",
  owner_suspended: "The workload's owner is suspended",
  no_owner: "Nobody owns this workload",
  login: "last login",
  usage: "last use of this access",
};

export const keyLabel = (k: string) => KEY[k] ?? k.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase());

export function valueLabel(key: string, v: unknown): string {
  if (v === null || v === undefined) return "never";
  if (Array.isArray(v)) return v.length === 0 ? "none" : v.join(", ");
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "number") {
    if (key === "peerShare" || key === "thresholdShare") return `${(v * 100).toFixed(1)}%`;
    if (key === "thresholdDays") return `${v} days`;
    return v.toLocaleString();
  }
  if (typeof v === "string") {
    if (key.endsWith("At") && !Number.isNaN(Date.parse(v))) return new Date(v).toLocaleDateString(undefined, { dateStyle: "medium" });
    if (key === "peerGroup") return v.replace(/^dept:/, "").replace(/^kind:/, "all ") + (v.startsWith("dept:") ? " team" : "s");
    return REASON[v] ?? v;
  }
  return JSON.stringify(v);
}

export const REC: Record<RecValue, string> = {
  keep: "Keep",
  revoke: "Revoke",
  downscope: "Downscope",
  needs_human: "Needs your judgment",
};

export const ROUTING: Record<string, string> = {
  app_owner: "You own this app",
  manager: "You manage this person",
  nhi_owner: "You own this workload",
  fallback: "Fallback reviewer",
  reassigned: "Reassigned to you",
};

export const GUARDRAIL: Record<string, string> = {
  invalid_output: "The model's answer was malformed, so this is the rules' recommendation.",
  uncited_evidence: "The model didn't cite evidence, so this is the rules' recommendation.",
  unknown_evidence_key: "The model cited a fact that isn't in the evidence, so this is the rules' recommendation.",
  low_confidence: "The model wasn't confident enough to recommend an action.",
  high_risk_not_auto_certified: "The model said keep, but high-risk access is never certified without a person.",
  refused: "The model declined, so this is the rules' recommendation.",
  llm_error: "The model was unavailable, so this is the rules' recommendation.",
};

export const WARNING: Record<string, string> = {
  self_review: "This is their own access.",
  reviewer_inactive: "They have left or are suspended.",
  no_relationship: "They don't own the app, don't manage this person and don't use the app.",
};

export const KIND: Record<string, string> = { human: "Person", service: "Service account", bot: "Bot", agent: "AI agent" };

export const SEVERITY_ORDER: Severity[] = ["critical", "high", "medium", "low"];

export function severityOfScore(score: number): Severity | null {
  if (score >= 100) return "critical";
  if (score >= 60) return "high";
  if (score >= 30) return "medium";
  if (score >= 10) return "low";
  return null;
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
