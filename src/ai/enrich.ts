import type { Db, ObjectId } from "mongodb";
import { C, type ReviewItem } from "../db/collections.js";
import { packetForItem } from "./evidence.js";
import { addUsage, costUsd, ZERO_USAGE, type LLMClient, type LLMUsage } from "./llm.js";
import { MongoCache, Recommender, mapLimit } from "./recommender.js";

export interface EnrichResult {
  items: number;
  llm: number;
  cached: number;
  fallbacks: number;
  usage: LLMUsage;
  costUsd: number | null;
}

/**
 * Replaces the rule-based recommendation on a campaign's pending attention
 * items with the model's. Routine items (no medium+ findings, ~96%) keep the
 * rules' "keep": calling a model there would cost money and add nothing.
 * Safe to re-run: items that already have a model answer are skipped.
 */
export async function enrichCampaign(
  db: Db,
  campaignId: ObjectId,
  llm: LLMClient,
  opts: { now?: Date; concurrency?: number; limit?: number; onError?: (err: unknown) => void } = {},
): Promise<EnrichResult> {
  const now = opts.now ?? new Date();
  const recommender = new Recommender(llm, new MongoCache(db), opts.onError);
  const items = await db
    .collection<ReviewItem>(C.reviewItems)
    .find({ campaignId, priority: "attention", status: "pending", "recommendation.source": "rules" })
    .sort({ riskScore: -1, _id: 1 })
    .limit(opts.limit ?? 0)
    .toArray();

  let usage = ZERO_USAGE;
  const counts = { llm: 0, cached: 0, fallbacks: 0 };
  await mapLimit(items, opts.concurrency ?? 8, async (item) => {
    const { packet, findings } = await packetForItem(db, item, now);
    const r = await recommender.recommend(packet, findings);
    usage = addUsage(usage, r.usage);
    if (r.rec.source === "rules") counts.fallbacks++;
    else if (r.cached) counts.cached++;
    else counts.llm++;
    await db.collection<ReviewItem>(C.reviewItems).updateOne({ _id: item._id, status: "pending" }, { $set: { recommendation: r.rec } });
  });
  return { items: items.length, ...counts, usage, costUsd: costUsd(llm.model, usage) };
}
