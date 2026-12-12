import type { Db, ObjectId } from "mongodb";
import { C, type ApproverWarning, type IdentityKind, type IdentityStatus, type RoutingReason } from "../db/collections.js";

export interface PersonRef {
  _id: ObjectId;
  kind: IdentityKind;
  status: IdentityStatus;
  managerId?: ObjectId;
  ownerIdentityId?: ObjectId;
  displayName?: string;
}

/** Looks up identities by id with a per-campaign cache; routing asks about the same managers and owners over and over. */
export class IdentityCache {
  private readonly cache = new Map<string, PersonRef | null>();

  constructor(private readonly db: Db) {}

  async load(ids: ObjectId[]): Promise<void> {
    const missing = new Map<string, ObjectId>();
    for (const id of ids) {
      const h = id.toHexString();
      if (!this.cache.has(h)) missing.set(h, id);
    }
    if (missing.size === 0) return;
    const found = await this.db
      .collection(C.identities)
      .find(
        { _id: { $in: [...missing.values()] } },
        { projection: { kind: 1, status: 1, managerId: 1, ownerIdentityId: 1, displayName: 1 } },
      )
      .toArray();
    for (const h of missing.keys()) this.cache.set(h, null);
    for (const d of found) this.cache.set(d._id.toHexString(), d as unknown as PersonRef);
  }

  /** Loads every identity in one query: cheaper than per-batch lookups when a campaign covers everyone. */
  async loadAll(): Promise<void> {
    for await (const d of this.db
      .collection(C.identities)
      .find({}, { projection: { kind: 1, status: 1, managerId: 1, ownerIdentityId: 1, displayName: 1 } })) {
      this.cache.set(d._id.toHexString(), d as unknown as PersonRef);
    }
  }

  get(id: ObjectId | undefined): PersonRef | undefined {
    return id ? (this.cache.get(id.toHexString()) ?? undefined) : undefined;
  }
}

export interface Route {
  reviewerId?: ObjectId;
  reason: RoutingReason;
}

const usable = (p: PersonRef | undefined, subject: ObjectId | undefined): p is PersonRef =>
  p !== undefined && p.status === "active" && p.kind === "human" && !(subject && p._id.equals(subject));

/**
 * Who reviews this access:
 * - a non-human identity → its owner, who knows what the workload needs
 * - otherwise → the app's owner, then the person's manager
 * - nobody suitable → the campaign's fallback reviewer, or the unassigned queue
 * Inactive people and the subject themselves are never chosen (no self-review).
 * The cache must already hold the subject, its manager/owner and the app owner.
 */
export function route(
  ids: IdentityCache,
  subjectId: ObjectId | undefined,
  appOwnerId: ObjectId | undefined,
  fallbackReviewerId: ObjectId | undefined,
): Route {
  const subject = ids.get(subjectId);
  if (subject && subject.kind !== "human") {
    const owner = ids.get(subject.ownerIdentityId);
    if (usable(owner, subjectId)) return { reviewerId: owner._id, reason: "nhi_owner" };
  }
  const appOwner = ids.get(appOwnerId);
  if (usable(appOwner, subjectId)) return { reviewerId: appOwner._id, reason: "app_owner" };
  const manager = ids.get(subject?.managerId);
  if (usable(manager, subjectId)) return { reviewerId: manager._id, reason: "manager" };
  return fallbackReviewerId ? { reviewerId: fallbackReviewerId, reason: "fallback" } : { reason: "fallback" };
}

/**
 * Checks a proposed reviewer, for reassignment or manual assignment:
 * - self_review: the reviewer is the person whose access it is
 * - reviewer_inactive: they've left or are suspended
 * - no_relationship: not the app owner, not the subject's manager (or their
 *   manager), not the NHI's owner, and no account in the app themselves
 */
export async function approverWarnings(
  db: Db,
  reviewerId: ObjectId,
  item: { identityId?: ObjectId; appId: ObjectId },
): Promise<ApproverWarning[]> {
  const ids = new IdentityCache(db);
  const app = await db.collection(C.apps).findOne({ _id: item.appId }, { projection: { ownerIdentityId: 1 } });
  await ids.load([reviewerId, ...(item.identityId ? [item.identityId] : [])]);
  const subject = ids.get(item.identityId);
  await ids.load([subject?.managerId, subject?.ownerIdentityId].filter((x): x is ObjectId => x !== undefined));
  const manager = ids.get(subject?.managerId);

  const warnings: ApproverWarning[] = [];
  const reviewer = ids.get(reviewerId);
  if (item.identityId?.equals(reviewerId)) warnings.push("self_review");
  if (!reviewer || reviewer.status !== "active") warnings.push("reviewer_inactive");

  const related =
    (app?.ownerIdentityId as ObjectId | undefined)?.equals(reviewerId) ||
    subject?.managerId?.equals(reviewerId) ||
    manager?.managerId?.equals(reviewerId) ||
    subject?.ownerIdentityId?.equals(reviewerId) ||
    (await db.collection(C.accounts).countDocuments({ identityId: reviewerId, appId: item.appId, status: "active" }, { limit: 1 })) > 0;
  if (!related) warnings.push("no_relationship");
  return warnings;
}
