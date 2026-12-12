import type { Db, ObjectId } from "mongodb";
import { C, type ReviewItem } from "../db/collections.js";

/**
 * Per-reviewer counters for a campaign: what the dashboard's reviewer list and
 * campaign metrics read. Counting a million review items on every request took
 * about 2 s (docs/benchmark.md); these rows are built once when a campaign is
 * generated and kept current with $inc on every decision and reassignment.
 *
 * MongoDB here runs without transactions, so an item update and its counter
 * update are two writes. If a process dies between them the counters drift by
 * one; `rebuildWorkload` recounts from the items.
 */
export interface ReviewerWorkload {
  campaignId: ObjectId;
  /** null: the unassigned queue. */
  reviewerId: ObjectId | null;
  total: number;
  pending: number;
  attentionPending: number;
}

/** Counts the items themselves: the source of truth the counters are checked against. */
export async function countWorkload(db: Db, campaignId: ObjectId): Promise<ReviewerWorkload[]> {
  const rows = await db
    .collection(C.reviewItems)
    .aggregate<{ _id: ObjectId | null; total: number; pending: number; attentionPending: number }>(
      [
        { $match: { campaignId } },
        {
          $group: {
            _id: { $ifNull: ["$reviewerId", null] },
            total: { $sum: 1 },
            pending: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } },
            attentionPending: { $sum: { $cond: [{ $and: [{ $eq: ["$status", "pending"] }, { $eq: ["$priority", "attention"] }] }, 1, 0] } },
          },
        },
      ],
      { allowDiskUse: true },
    )
    .toArray();
  return rows.map(({ _id, ...n }) => ({ campaignId, reviewerId: _id, ...n }));
}

export async function rebuildWorkload(db: Db, campaignId: ObjectId): Promise<void> {
  const rows = await countWorkload(db, campaignId);
  const coll = db.collection<ReviewerWorkload>(C.reviewerWorkload);
  await coll.deleteMany({ campaignId });
  if (rows.length > 0) await coll.insertMany(rows, { ordered: false });
}

/** The counters, building them first for a campaign that has none (one generated before they existed). */
export async function getWorkload(db: Db, campaignId: ObjectId, opts: { limit?: number } = {}): Promise<ReviewerWorkload[]> {
  const coll = db.collection<ReviewerWorkload>(C.reviewerWorkload);
  const read = () =>
    coll
      .find({ campaignId }, { projection: { _id: 0 } })
      .sort({ attentionPending: -1, pending: -1, reviewerId: 1 })
      .limit(opts.limit ?? 0)
      .toArray();
  let rows = await read();
  if (rows.length === 0 && (await db.collection(C.reviewItems).findOne({ campaignId }, { projection: { _id: 1 } }))) {
    await rebuildWorkload(db, campaignId);
    rows = await read();
  }
  return rows;
}

/** Campaign-wide sums of the counters, added up server-side: one small document back, however many reviewers. */
export async function workloadTotals(
  db: Db,
  campaignId: ObjectId,
): Promise<{ total: number; pending: number; attentionPending: number; unassigned: number; reviewers: number }> {
  const sum = () =>
    db
      .collection<ReviewerWorkload>(C.reviewerWorkload)
      .aggregate<{ total: number; pending: number; attentionPending: number; unassigned: number; reviewers: number }>([
        { $match: { campaignId } },
        {
          $group: {
            _id: null,
            total: { $sum: "$total" },
            pending: { $sum: "$pending" },
            attentionPending: { $sum: "$attentionPending" },
            unassigned: { $sum: { $cond: [{ $eq: ["$reviewerId", null] }, "$total", 0] } },
            reviewers: { $sum: { $cond: [{ $and: [{ $ne: ["$reviewerId", null] }, { $gt: ["$total", 0] }] }, 1, 0] } },
          },
        },
        { $project: { _id: 0 } },
      ])
      .toArray();
  let [row] = await sum();
  if (!row && (await db.collection(C.reviewItems).findOne({ campaignId }, { projection: { _id: 1 } }))) {
    await rebuildWorkload(db, campaignId);
    [row] = await sum();
  }
  return row ?? { total: 0, pending: 0, attentionPending: 0, unassigned: 0, reviewers: 0 };
}

const attention = (item: Pick<ReviewItem, "priority">) => (item.priority === "attention" ? 1 : 0);

/** A pending item was decided. */
export async function countDecided(db: Db, item: Pick<ReviewItem, "campaignId" | "reviewerId" | "priority">): Promise<void> {
  await db
    .collection<ReviewerWorkload>(C.reviewerWorkload)
    .updateOne({ campaignId: item.campaignId, reviewerId: item.reviewerId ?? null }, { $inc: { pending: -1, attentionPending: -attention(item) } });
}

/** A pending item moved from one reviewer (or the unassigned queue) to another. */
export async function countReassigned(
  db: Db,
  before: Pick<ReviewItem, "campaignId" | "reviewerId" | "priority">,
  to: ObjectId,
): Promise<void> {
  const coll = db.collection<ReviewerWorkload>(C.reviewerWorkload);
  const a = attention(before);
  await coll.bulkWrite(
    [
      { updateOne: { filter: { campaignId: before.campaignId, reviewerId: before.reviewerId ?? null }, update: { $inc: { total: -1, pending: -1, attentionPending: -a } } } },
      { updateOne: { filter: { campaignId: before.campaignId, reviewerId: to }, update: { $inc: { total: 1, pending: 1, attentionPending: a } }, upsert: true } },
    ],
    { ordered: true },
  );
}
