import type { ObjectId } from "mongodb";

/**
 * Canonical model. See docs/adr/001-data-model.md for the reasoning behind
 * each shape, especially the copied fields on `grants`.
 */

export type IdentityKind = "human" | "service" | "agent" | "bot";
export type IdentityStatus = "active" | "suspended" | "departed";

/** One real-world actor: a person, a service account, a bot or an AI agent. */
export interface Identity {
  _id: ObjectId;
  kind: IdentityKind;
  displayName: string;
  email?: string;
  /** For non-human identities: the human accountable for it. */
  ownerIdentityId?: ObjectId;
  department?: string;
  managerId?: ObjectId;
  status: IdentityStatus;
  lastSeenAt?: Date;
  /** Natural key for non-human identities: `${appId}:${externalId}`. Humans resolve by email. */
  sourceKey?: string;
}

export interface App {
  _id: ObjectId;
  key: string; // e.g. "github:acme", "gws:acme.com"
  name: string;
  connectorType: ConnectorType;
  ownerIdentityId?: ObjectId;
}

export type ConnectorType = "github" | "google_workspace" | "slack" | "synthetic";

/** An identity's account inside one app. */
export interface Account {
  _id: ObjectId;
  identityId?: ObjectId; // unset until identity resolution links it
  appId: ObjectId;
  externalId: string;
  username: string;
  status: "active" | "suspended" | "deleted";
  createdAt?: Date;
  lastLoginAt?: Date;
  /** Hash of the normalised source record; unchanged hash => skip the write. */
  sourceHash: string;
  /** Account from outside the organisation: outside collaborator, guest, contractor. */
  external?: boolean;
  /** Fingerprint of the credential (token, key) the account authenticates with, if the source exposes it. */
  credentialId?: string;
  /** Last sync run that saw this record; full syncs tombstone the rest. */
  lastSeenRunId?: ObjectId;
  /** Set when a full sync stops seeing this account (tombstone). */
  missingSince?: Date;
}

export type EntitlementType = "role" | "group" | "scope" | "permission";
export type RiskLevel = "low" | "medium" | "high" | "critical";

/** A permission or role that can be granted inside one app. */
export interface Entitlement {
  _id: ObjectId;
  appId: ObjectId;
  externalId: string;
  name: string;
  type: EntitlementType;
  riskLevel: RiskLevel;
  sensitive: boolean;
  sourceHash: string;
  lastSeenRunId?: ObjectId;
  missingSince?: Date;
}

/**
 * An account holding an entitlement. The high-volume collection (1M+ rows).
 * `identityId` and `appId` are copied from the account so the hottest queries
 * ("all access for identity X", "all grants in app Y") need no $lookup.
 */
export interface Grant {
  _id: ObjectId;
  accountId: ObjectId;
  entitlementId: ObjectId;
  identityId?: ObjectId;
  appId: ObjectId;
  grantedAt?: Date;
  lastUsedAt?: Date;
  source: "direct" | "group";
  sourceHash: string;
  lastSeenRunId?: ObjectId;
  missingSince?: Date;
}

export interface Connector {
  _id: ObjectId;
  appId: ObjectId;
  type: ConnectorType;
  /** Non-secret settings, e.g. `{ org: "acme" }`. Secrets come from the environment. */
  config: Record<string, string>;
  /** Watermark for incremental syncs: start time of the last successful run. */
  lastSuccessfulSyncStartedAt?: Date;
  lastFullSyncAt?: Date;
}

export type SyncRunStatus = "running" | "succeeded" | "partial" | "failed";
export type ResourceState = "pending" | "running" | "succeeded" | "failed";
export type SyncResource = "users" | "nonHumanIdentities" | "entitlements" | "grants";

export interface SyncRun {
  _id: ObjectId;
  connectorId: ObjectId;
  appId: ObjectId;
  mode: "full" | "incremental";
  /** Incremental runs only: fetch records changed since this time. */
  updatedSince?: Date;
  status: SyncRunStatus;
  startedAt: Date;
  finishedAt?: Date;
  /** Grants start only once the other three are terminal: they reference accounts and entitlements. */
  resources: Record<SyncResource, { state: ResourceState; pages: number; error?: string }>;
  /** Approximate under retries: a retried page is counted again. */
  counts: { pagesDone: number; pagesFailed: number; written: number; unchanged: number; unresolved: number };
  tombstoned?: number;
}

export type Severity = "low" | "medium" | "high" | "critical";

export interface SodPolicy {
  _id: ObjectId;
  name: string;
  leftEntitlementIds: ObjectId[];
  rightEntitlementIds: ObjectId[];
  severity: Severity;
}

export type FindingType =
  | "dormant_access"
  | "orphaned_account"
  | "peer_outlier"
  | "sod_conflict"
  | "shared_credential"
  | "sensitive_external";

export type FindingStatus = "open" | "exempted" | "resolved";

export interface Finding {
  _id: ObjectId;
  type: FindingType;
  /** Stable identity of the finding across runs, e.g. `dormant_access:<accountId>`. */
  fingerprint: string;
  identityId?: ObjectId;
  appId?: ObjectId;
  accountIds: ObjectId[];
  grantIds: ObjectId[];
  severity: Severity;
  /** Structured, keyed evidence. The AI recommender may only cite these keys. */
  evidence: Record<string, unknown>;
  status: FindingStatus;
  detectedAt: Date;
  lastDetectedAt: Date;
  lastDetectedRunId: ObjectId;
  resolvedAt?: Date;
  /** Hash of the stored content; a re-run that finds the same thing only bumps the run marker. */
  contentHash?: string;
}

/** One run of the risk engine; per-rule timings feed the scale benchmark. */
export interface RiskRun {
  _id: ObjectId;
  startedAt: Date;
  finishedAt?: Date;
  status: "running" | "succeeded" | "failed";
  error?: string;
  rules: Partial<Record<FindingType, { findings: number; ms: number }>>;
  resolved?: number;
}

export interface CampaignScope {
  appIds?: ObjectId[];
  identityKinds?: IdentityKind[];
}

export interface Campaign {
  _id: ObjectId;
  name: string;
  scope: CampaignScope;
  /** Where items go when no owner or manager can review them. Unset = the unassigned queue. */
  fallbackReviewerId?: ObjectId;
  status: "generating" | "active" | "closed";
  dueAt: Date;
  createdAt: Date;
  generatedAt?: Date;
  generationMs?: number;
  counts?: { items: number; attention: number; unassigned: number };
}

export type Recommendation = "keep" | "revoke" | "downscope";
export type RoutingReason = "app_owner" | "manager" | "nhi_owner" | "fallback" | "reassigned";
export type ApproverWarning = "self_review" | "reviewer_inactive" | "no_relationship";

/** Why a guardrail changed or replaced the model's answer. */
export type GuardrailCode =
  | "invalid_output"
  | "uncited_evidence"
  | "unknown_evidence_key"
  | "low_confidence"
  | "high_risk_not_auto_certified"
  | "refused"
  | "llm_error";

export interface ItemRecommendation {
  value: Recommendation | "needs_human";
  confidence: number;
  reasons: string[];
  citedEvidenceKeys: string[];
  source: "llm" | "rules";
  /** The model that answered, when source is llm. */
  model?: string;
  /** Set when a guardrail overrode the model, or forced the rules fallback. */
  guardrail?: GuardrailCode;
}

/** One grant under review inside a campaign. Display fields are copied in so the queue API needs no joins. */
export interface ReviewItem {
  _id: ObjectId;
  campaignId: ObjectId;
  grantId: ObjectId;
  accountId: ObjectId;
  entitlementId: ObjectId;
  identityId?: ObjectId;
  appId: ObjectId;
  /** Unset = the campaign's unassigned queue. */
  reviewerId?: ObjectId;
  routing: { reason: RoutingReason; warnings: ApproverWarning[] };
  status: "pending" | "decided";
  riskScore: number;
  /** "attention" items are shown first; "routine" ones are ordinary access with no findings. */
  priority: "attention" | "routine";
  findingIds: ObjectId[];
  findingTypes: FindingType[];
  recommendation: ItemRecommendation;
  display: {
    identityName: string;
    identityKind?: IdentityKind;
    entitlementName: string;
    entitlementRisk: RiskLevel;
    sensitive: boolean;
    appName: string;
    account: string;
  };
  firstViewedAt?: Date;
  decisionId?: ObjectId;
}

export interface Decision {
  _id: ObjectId;
  reviewItemId: ObjectId;
  campaignId: ObjectId;
  reviewerId: ObjectId;
  decision: Recommendation;
  comment?: string;
  /** Time from the reviewer first opening the item to deciding; undefined if decided unseen. */
  msToDecide?: number;
  recommended: ItemRecommendation["value"];
  agreedWithRecommendation: boolean;
  exemptionId?: ObjectId;
  /** Kept despite an open SoD conflict and no exemption: what the dashboard counts. */
  sodCertifiedWithoutExemption: boolean;
  decidedAt: Date;
}

export interface Exemption {
  _id: ObjectId;
  findingIds: ObjectId[];
  reviewItemId: ObjectId;
  grantedBy: ObjectId;
  reason: string;
  expiresAt: Date;
  status: "active" | "expired";
  createdAt: Date;
  expiredAt?: Date;
}

export interface RemediationTask {
  _id: ObjectId;
  decisionId: ObjectId;
  reviewItemId: ObjectId;
  grantId: ObjectId;
  appId: ObjectId;
  action: "revoke" | "downscope";
  status: "open" | "done" | "cancelled";
  /** What would be done in the source app; Attest never deprovisions itself. */
  dryRunPlan: string;
  createdAt: Date;
}

/** Collection names in one place so nothing hard-codes strings. */
export const C = {
  identities: "identities",
  apps: "apps",
  accounts: "accounts",
  entitlements: "entitlements",
  grants: "grants",
  connectors: "connectors",
  syncRuns: "syncRuns",
  sodPolicies: "sodPolicies",
  findings: "findings",
  riskRuns: "riskRuns",
  campaigns: "campaigns",
  reviewItems: "reviewItems",
  decisions: "decisions",
  remediationTasks: "remediationTasks",
  exemptions: "exemptions",
  recommendationCache: "recommendationCache",
  reviewerWorkload: "reviewerWorkload",
} as const;
