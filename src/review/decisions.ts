import { ObjectId, type Db } from "mongodb";
import { countDecided, countReassigned } from "./workload.js";
import { instruments } from "../observability.js";
import {
  C,
  type ApproverWarning,
  type Campaign,
  type Decision,
  type Exemption,
  type Finding,
  type Recommendation,
  type RemediationTask,
  type ReviewItem,
} from "../db/collections.js";
import { approverWarnings } from "./routing.js";

/** A failed review action, with the HTTP status the API should answer with. */
export class ReviewError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 422,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ReviewError";
  }
}

export const MAX_EXEMPTION_DAYS = 365;
const DAY = 86_400_000;

export async function getItem(db: Db, itemId: ObjectId): Promise<ReviewItem> {
  const item = await db.collection<ReviewItem>(C.reviewItems).findOne({ _id: itemId });
  if (!item) throw new ReviewError(404, "not_found", "review item not found");
  return item;
}

/**
 * The reviewer opens an item. The first open starts the clock for
 * "seconds per decision", which is how rubber-stamping is measured.
 */
export async function openItem(db: Db, itemId: ObjectId, actorId: ObjectId, now = new Date()): Promise<ReviewItem> {
  const item = await getItem(db, itemId);
  if (item.reviewerId?.equals(actorId) && !item.firstViewedAt) {
    await db.collection<ReviewItem>(C.reviewItems).updateOne({ _id: itemId, firstViewedAt: { $exists: false } }, { $set: { firstViewedAt: now } });
    return { ...item, firstViewedAt: now };
  }
  return item;
}

export interface DecideInput {
  itemId: ObjectId;
  actorId: ObjectId;
  decision: Recommendation;
  comment?: string;
  /** Keep despite an SoD conflict, until a date. */
  exemption?: { reason: string; expiresAt: Date };
}

export interface DecideResult {
  decision: Decision;
  remediationTask?: RemediationTask;
  exemption?: Exemption;
}

/**
 * Records a decision. Only the assigned reviewer may decide, once.
 * - revoke / downscope → a remediation task with a dry-run plan
 * - keep with an exemption → the item's SoD findings become `exempted` until the date
 * - keep on an SoD conflict without an exemption is allowed, but flagged on the
 *   decision: the dashboard counts these
 */
export async function decide(db: Db, input: DecideInput, now = new Date()): Promise<DecideResult> {
  const item = await getItem(db, input.itemId);
  if (!item.reviewerId?.equals(input.actorId)) {
    throw new ReviewError(403, "not_assigned", "only the assigned reviewer can decide this item");
  }
  if (item.status === "decided") throw new ReviewError(409, "already_decided", "this item has already been decided");

  const sodFindings = await db
    .collection<Finding>(C.findings)
    .find({ _id: { $in: item.findingIds }, type: "sod_conflict", status: "open" }, { projection: { _id: 1 } })
    .toArray();

  if (input.exemption) {
    const { reason, expiresAt } = input.exemption;
    if (input.decision !== "keep") throw new ReviewError(422, "exemption_requires_keep", "an exemption only makes sense when keeping access");
    if (sodFindings.length === 0) throw new ReviewError(422, "no_sod_conflict", "this item has no open SoD conflict to exempt");
    if (reason.trim().length < 10) throw new ReviewError(422, "reason_too_short", "explain the exemption in at least 10 characters");
    if (expiresAt <= now || expiresAt.getTime() > now.getTime() + MAX_EXEMPTION_DAYS * DAY) {
      throw new ReviewError(422, "bad_expiry", `an exemption must expire within ${MAX_EXEMPTION_DAYS} days`);
    }
  }

  // Claim the item first: of two concurrent decisions, exactly one wins.
  const decisionId = new ObjectId();
  const claimed = await db
    .collection<ReviewItem>(C.reviewItems)
    .updateOne({ _id: item._id, status: "pending" }, { $set: { status: "decided", decisionId } });
  if (claimed.modifiedCount === 0) throw new ReviewError(409, "already_decided", "this item has already been decided");
  await countDecided(db, item);
  instruments.decisions.add(1, { decision: input.decision, priority: item.priority });

  let exemption: Exemption | undefined;
  if (input.exemption) {
    exemption = {
      _id: new ObjectId(),
      findingIds: sodFindings.map((f) => f._id),
      reviewItemId: item._id,
      grantedBy: input.actorId,
      reason: input.exemption.reason.trim(),
      expiresAt: input.exemption.expiresAt,
      status: "active",
      createdAt: now,
    };
    await db.collection<Exemption>(C.exemptions).insertOne(exemption);
    await db
      .collection<Finding>(C.findings)
      .updateMany({ _id: { $in: exemption.findingIds }, status: "open" }, { $set: { status: "exempted" } });
  }

  const recommended = item.recommendation.value;
  const decision: Decision = {
    _id: decisionId,
    reviewItemId: item._id,
    campaignId: item.campaignId,
    reviewerId: input.actorId,
    decision: input.decision,
    ...(input.comment ? { comment: input.comment } : {}),
    ...(item.firstViewedAt ? { msToDecide: now.getTime() - item.firstViewedAt.getTime() } : {}),
    recommended,
    agreedWithRecommendation: recommended === input.decision,
    ...(exemption ? { exemptionId: exemption._id } : {}),
    sodCertifiedWithoutExemption: input.decision === "keep" && sodFindings.length > 0 && !exemption,
    decidedAt: now,
  };
  await db.collection<Decision>(C.decisions).insertOne(decision);

  let remediationTask: RemediationTask | undefined;
  if (input.decision !== "keep") {
    const verb = input.decision === "revoke" ? "Remove" : "Replace with a narrower role:";
    remediationTask = {
      _id: new ObjectId(),
      decisionId,
      reviewItemId: item._id,
      grantId: item.grantId,
      appId: item.appId,
      action: input.decision,
      status: "open",
      dryRunPlan: `${verb} "${item.display.entitlementName}" for ${item.display.account} in ${item.display.appName}`,
      createdAt: now,
    };
    await db.collection<RemediationTask>(C.remediationTasks).insertOne(remediationTask);
  }

  return { decision, ...(remediationTask ? { remediationTask } : {}), ...(exemption ? { exemption } : {}) };
}

/**
 * Moves an item to another reviewer. If the new reviewer looks wrong (it's
 * their own access, they've left, or they have no relationship to the person
 * or the app), the move is refused with the warnings unless `force` is set.
 */
export async function reassign(
  db: Db,
  input: { itemId: ObjectId; reviewerId: ObjectId; force?: boolean },
): Promise<{ item: ReviewItem; warnings: ApproverWarning[] }> {
  const item = await getItem(db, input.itemId);
  if (item.status === "decided") throw new ReviewError(409, "already_decided", "a decided item can't be reassigned");
  const warnings = await approverWarnings(db, input.reviewerId, item);
  if (warnings.length > 0 && !input.force) {
    throw new ReviewError(409, "likely_wrong_approver", "this reviewer looks wrong for this item", { warnings });
  }
  const routing = { reason: "reassigned" as const, warnings };
  // The item as it was just before this write: counters move from whoever really held it.
  const before = await db
    .collection<ReviewItem>(C.reviewItems)
    .findOneAndUpdate(
      { _id: item._id, status: "pending" },
      { $set: { reviewerId: input.reviewerId, routing }, $unset: { firstViewedAt: "" } },
      { returnDocument: "before", projection: { campaignId: 1, reviewerId: 1, priority: 1 } },
    );
  if (!before) throw new ReviewError(409, "already_decided", "a decided item can't be reassigned");
  await countReassigned(db, before, input.reviewerId);
  const { firstViewedAt: _drop, ...rest } = item;
  return { item: { ...rest, reviewerId: input.reviewerId, routing }, warnings };
}

/**
 * Expired exemptions reopen their findings, so the conflict comes back for
 * review instead of staying silently accepted. Runs at the start of every risk run.
 */
export async function expireExemptions(db: Db, now = new Date()): Promise<number> {
  const due = await db
    .collection<Exemption>(C.exemptions)
    .find({ status: "active", expiresAt: { $lte: now } }, { projection: { findingIds: 1 } })
    .toArray();
  if (due.length === 0) return 0;
  await db
    .collection<Exemption>(C.exemptions)
    .updateMany({ _id: { $in: due.map((e) => e._id) }, status: "active" }, { $set: { status: "expired", expiredAt: now } });
  await db
    .collection<Finding>(C.findings)
    .updateMany({ _id: { $in: due.flatMap((e) => e.findingIds) }, status: "exempted" }, { $set: { status: "open" } });
  return due.length;
}

export async function getCampaign(db: Db, id: ObjectId): Promise<Campaign> {
  const c = await db.collection<Campaign>(C.campaigns).findOne({ _id: id });
  if (!c) throw new ReviewError(404, "not_found", "campaign not found");
  return c;
}
