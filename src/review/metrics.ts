import type { Db, ObjectId } from "mongodb";
import { C, type Decision } from "../db/collections.js";
import { getCampaign } from "./decisions.js";

/** A keep decided this fast (or without ever opening the item) is counted as a rubber stamp. */
export const RUBBER_STAMP_MS = 3_000;

export interface CampaignMetrics {
  items: { total: number; pending: number; decided: number; attention: number; attentionPending: number; unassigned: number };
  decisions: { keep: number; revoke: number; downscope: number };
  medianSecondsPerDecision: number | null;
  /** Share of keeps that were decided in under 3 s or unseen. */
  rubberStampRate: number | null;
  /** Share of decisions that went against a definite recommendation. */
  disagreementRate: number | null;
  overdueItems: number;
  sodCertifiedWithoutExemption: number;
  reviewers: number;
}

const ratio = (n: number, d: number) => (d === 0 ? null : Math.round((n / d) * 1000) / 1000);

/** The review-quality numbers the dashboard shows for one campaign. */
export async function campaignMetrics(db: Db, campaignId: ObjectId, now = new Date()): Promise<CampaignMetrics> {
  const campaign = await getCampaign(db, campaignId);
  const items = db.collection(C.reviewItems);

  const [itemCounts] = await items
    .aggregate<{ total: number; pending: number; attention: number; attentionPending: number; unassigned: number; reviewers: ObjectId[] }>([
      { $match: { campaignId } },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          pending: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } },
          attention: { $sum: { $cond: [{ $eq: ["$priority", "attention"] }, 1, 0] } },
          attentionPending: {
            $sum: { $cond: [{ $and: [{ $eq: ["$priority", "attention"] }, { $eq: ["$status", "pending"] }] }, 1, 0] },
          },
          unassigned: { $sum: { $cond: [{ $ifNull: ["$reviewerId", false] }, 0, 1] } },
          reviewers: { $addToSet: "$reviewerId" },
        },
      },
    ])
    .toArray();

  const decisions = await db
    .collection<Decision>(C.decisions)
    .find({ campaignId }, { projection: { decision: 1, msToDecide: 1, recommended: 1, agreedWithRecommendation: 1, sodCertifiedWithoutExemption: 1 } })
    .toArray();

  const times = decisions.flatMap((d) => (d.msToDecide !== undefined ? [d.msToDecide] : [])).sort((a, b) => a - b);
  const median = times.length === 0 ? null : times.length % 2 ? times[(times.length - 1) / 2]! : (times[times.length / 2 - 1]! + times[times.length / 2]!) / 2;
  const keeps = decisions.filter((d) => d.decision === "keep");
  const stamped = keeps.filter((d) => d.msToDecide === undefined || d.msToDecide < RUBBER_STAMP_MS).length;
  const definite = decisions.filter((d) => d.recommended !== "needs_human");
  const pending = itemCounts?.pending ?? 0;

  return {
    items: {
      total: itemCounts?.total ?? 0,
      pending,
      decided: (itemCounts?.total ?? 0) - pending,
      attention: itemCounts?.attention ?? 0,
      attentionPending: itemCounts?.attentionPending ?? 0,
      unassigned: itemCounts?.unassigned ?? 0,
    },
    decisions: {
      keep: keeps.length,
      revoke: decisions.filter((d) => d.decision === "revoke").length,
      downscope: decisions.filter((d) => d.decision === "downscope").length,
    },
    medianSecondsPerDecision: median === null ? null : Math.round(median / 100) / 10,
    rubberStampRate: ratio(stamped, keeps.length),
    disagreementRate: ratio(definite.filter((d) => !d.agreedWithRecommendation).length, definite.length),
    overdueItems: now > campaign.dueAt ? pending : 0,
    sodCertifiedWithoutExemption: decisions.filter((d) => d.sodCertifiedWithoutExemption).length,
    reviewers: (itemCounts?.reviewers ?? []).filter((r) => r !== null).length,
  };
}
