import type { CreateIndexesOptions, Db, IndexSpecification } from "mongodb";
import { C } from "./collections.js";

export interface IndexDef {
  collection: string;
  key: IndexSpecification;
  options: CreateIndexesOptions & { name: string };
  /** The query this index exists for. Every index must earn its write cost. */
  why: string;
}

/**
 * Every index in the system, with the query that justifies it.
 * Changing this list should come with an `explain()` before/after.
 */
export const INDEXES: IndexDef[] = [
  // --- sync idempotency: upsert on (appId, externalId) ---
  {
    collection: C.accounts,
    key: { appId: 1, externalId: 1 },
    options: { name: "uniq_app_external", unique: true },
    why: "Sync upserts accounts by source id.",
  },
  {
    collection: C.entitlements,
    key: { appId: 1, externalId: 1 },
    options: { name: "uniq_app_external", unique: true },
    why: "Sync upserts entitlements by source id.",
  },
  {
    collection: C.grants,
    key: { accountId: 1, entitlementId: 1 },
    options: { name: "uniq_account_entitlement", unique: true },
    why: "Sync upserts grants; one row per (account, entitlement).",
  },
  {
    collection: C.accounts,
    key: { identityId: 1 },
    options: { name: "identity", sparse: true },
    why: "Identity detail page; orphaned-account rule.",
  },

  // --- hot read paths (ADR-001) ---
  {
    collection: C.grants,
    key: { identityId: 1, appId: 1 },
    options: { name: "identity_app" },
    why: "All access for an identity, optionally within one app (review item detail, SoD check).",
  },
  {
    collection: C.grants,
    key: { entitlementId: 1 },
    options: { name: "entitlement" },
    why: "Who holds entitlement X (peer comparison, SoD policy expansion).",
  },
  {
    collection: C.grants,
    key: { lastUsedAt: 1 },
    options: { name: "last_used", sparse: true },
    why: "Dormant-access rule: lastUsedAt older than N days.",
  },
  {
    collection: C.reviewItems,
    key: { campaignId: 1, reviewerId: 1, status: 1, riskScore: -1, _id: 1 },
    options: { name: "reviewer_queue" },
    why: "Reviewer queue API: my pending items, riskiest first, keyset-paginated on (riskScore, _id) with no in-memory sort.",
  },

  // --- review campaigns ---
  {
    collection: C.reviewItems,
    key: { campaignId: 1, grantId: 1 },
    options: { name: "uniq_campaign_grant", unique: true },
    why: "Campaign generation is idempotent: one item per grant per campaign.",
  },
  {
    collection: C.reviewerWorkload,
    key: { campaignId: 1, reviewerId: 1 },
    options: { name: "uniq_campaign_reviewer", unique: true },
    why: "One counter row per reviewer per campaign, updated with $inc on every decision and reassignment.",
  },
  {
    collection: C.reviewerWorkload,
    key: { campaignId: 1, attentionPending: -1, pending: -1, reviewerId: 1 },
    options: { name: "campaign_most_risk_left" },
    why: "Dashboard reviewer list: who has the most risk left, without counting a million items.",
  },
  {
    collection: C.reviewItems,
    key: { campaignId: 1, priority: 1, status: 1 },
    options: { name: "campaign_priority_status" },
    why: "Campaign progress and attention counts.",
  },
  {
    collection: C.findings,
    key: { grantIds: 1 },
    options: { name: "grant_ids" },
    why: "Campaign generation attaches each grant's open findings (multikey).",
  },
  {
    collection: C.exemptions,
    key: { status: 1, expiresAt: 1 },
    options: { name: "status_expiry" },
    why: "Expiry job: active exemptions past their date.",
  },
  {
    collection: C.remediationTasks,
    key: { status: 1, createdAt: 1 },
    options: { name: "status_created" },
    why: "Open remediation tasks, oldest first.",
  },

  // --- tombstone sweep after a successful full sync (ADR-002) ---
  {
    collection: C.accounts,
    key: { appId: 1, lastSeenRunId: 1 },
    options: { name: "app_last_seen" },
    why: "Full-sync sweep: records in this app the latest run did not see.",
  },
  {
    collection: C.entitlements,
    key: { appId: 1, lastSeenRunId: 1 },
    options: { name: "app_last_seen" },
    why: "Full-sync sweep: records in this app the latest run did not see.",
  },
  {
    collection: C.grants,
    key: { appId: 1, lastSeenRunId: 1 },
    options: { name: "app_last_seen" },
    why: "Full-sync sweep: records in this app the latest run did not see.",
  },

  // --- risk engine (rules in src/risk) ---
  {
    collection: C.accounts,
    key: { lastLoginAt: 1 },
    options: { name: "last_login", sparse: true },
    why: "Dormant-access rule: accounts not logged into for N days.",
  },
  {
    collection: C.accounts,
    key: { credentialId: 1 },
    options: { name: "credential", sparse: true },
    why: "Shared-credential rule: accounts authenticating with the same credential.",
  },
  {
    collection: C.accounts,
    key: { external: 1 },
    options: { name: "external", partialFilterExpression: { external: true } },
    why: "Sensitive-external rule: only external accounts are indexed.",
  },
  {
    collection: C.identities,
    key: { status: 1 },
    options: { name: "status" },
    why: "Orphaned-account rule: departed and suspended identities.",
  },
  {
    collection: C.findings,
    key: { fingerprint: 1 },
    options: { name: "uniq_fingerprint", unique: true },
    why: "Risk runs upsert findings by fingerprint, so a finding keeps its id and status across runs.",
  },
  {
    collection: C.findings,
    key: { status: 1, lastDetectedRunId: 1 },
    options: { name: "status_last_run" },
    why: "Resolve open findings the latest risk run no longer detects.",
  },

  // --- supporting ---
  {
    collection: C.identities,
    key: { sourceKey: 1 },
    options: { name: "source_key", unique: true, partialFilterExpression: { sourceKey: { $type: "string" } } },
    why: "Non-human identities are upserted by `${appId}:${externalId}`.",
  },
  {
    collection: C.identities,
    key: { email: 1 },
    options: { name: "email", unique: true, partialFilterExpression: { email: { $type: "string" } } },
    why: "Identity resolution matches accounts to people by email.",
  },
  {
    collection: C.identities,
    key: { department: 1, kind: 1 },
    options: { name: "dept_kind" },
    why: "Peer groups for the over-privilege rule.",
  },
  {
    collection: C.findings,
    key: { identityId: 1, status: 1 },
    options: { name: "identity_status" },
    why: "Open findings for an identity when building review items.",
  },
  {
    collection: C.syncRuns,
    key: { connectorId: 1, startedAt: -1 },
    options: { name: "connector_recent" },
    why: "Latest sync run per connector.",
  },
  {
    collection: C.decisions,
    key: { campaignId: 1, decidedAt: 1 },
    options: { name: "campaign_time" },
    why: "Review-quality dashboard aggregations per campaign.",
  },
];

export async function ensureIndexes(db: Db): Promise<void> {
  for (const idx of INDEXES) {
    await db.collection(idx.collection).createIndex(idx.key, idx.options);
  }
}
