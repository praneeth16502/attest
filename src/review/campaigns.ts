import { MongoBulkWriteError, ObjectId, type Db, type Document } from "mongodb";
import {
  C,
  type Campaign,
  type CampaignScope,
  type FindingType,
  type ReviewItem,
  type RiskLevel,
  type Severity,
} from "../db/collections.js";
import { LIVE, batches } from "../risk/context.js";
import { IdentityCache, route } from "./routing.js";
import { rebuildWorkload } from "./workload.js";
import { instruments, withSpan } from "../observability.js";
import { priorityOf, riskScore, ruleRecommendation, type ItemFinding } from "./scoring.js";

export interface CreateCampaignInput {
  name: string;
  scope: CampaignScope;
  dueAt: Date;
  fallbackReviewerId?: ObjectId;
}

/**
 * Creates a campaign and generates one review item per live grant in scope:
 * routed to a reviewer, scored from the grant's open findings, given a
 * rule-based recommendation, and carrying the display fields the queue shows.
 */
export async function createCampaign(
  db: Db,
  input: CreateCampaignInput,
  opts: { now?: Date; batchSize?: number } = {},
): Promise<Campaign> {
  const now = opts.now ?? new Date();
  const campaign: Campaign = {
    _id: new ObjectId(),
    name: input.name,
    scope: input.scope,
    ...(input.fallbackReviewerId ? { fallbackReviewerId: input.fallbackReviewerId } : {}),
    status: "generating",
    dueAt: input.dueAt,
    createdAt: now,
  };
  const campaigns = db.collection<Campaign>(C.campaigns);
  await campaigns.insertOne(campaign);

  const t0 = performance.now();
  const counts = await withSpan("campaign.generate", { "attest.campaign_id": campaign._id.toHexString() }, async (span) => {
    const c = await generateItems(db, campaign, opts.batchSize ?? 1_000);
    await rebuildWorkload(db, campaign._id);
    span.setAttributes({ "attest.items": c.items, "attest.items.attention": c.attention, "attest.items.unassigned": c.unassigned });
    return c;
  });
  const generationMs = Math.round(performance.now() - t0);
  instruments.campaignSeconds.record(generationMs / 1000);
  instruments.reviewItems.add(counts.attention, { priority: "attention" });
  instruments.reviewItems.add(counts.items - counts.attention, { priority: "routine" });
  await campaigns.updateOne({ _id: campaign._id }, { $set: { status: "active", generatedAt: new Date(), generationMs, counts } });
  return { ...campaign, status: "active", generationMs, counts };
}

async function generateItems(db: Db, campaign: Campaign, batchSize: number): Promise<NonNullable<Campaign["counts"]>> {
  const appFilter = campaign.scope.appIds?.length ? { appId: { $in: campaign.scope.appIds } } : {};
  const kinds = campaign.scope.identityKinds?.length ? new Set(campaign.scope.identityKinds) : undefined;

  const apps = new Map<string, Document>();
  for await (const a of db.collection(C.apps).find(campaign.scope.appIds?.length ? { _id: { $in: campaign.scope.appIds } } : {})) {
    apps.set(a._id.toHexString(), a);
  }
  const ents = new Map<string, Document>();
  for await (const e of db.collection(C.entitlements).find(appFilter, { projection: { name: 1, riskLevel: 1, sensitive: 1 } })) {
    ents.set(e._id.toHexString(), e);
  }

  // Every identity up front (tens of thousands of small docs, one query) instead of two lookups per batch.
  const ids = new IdentityCache(db);
  await ids.loadAll();

  const counts = { items: 0, attention: 0, unassigned: 0 };
  const grantFilter = { ...appFilter, ...LIVE };

  /** One batch of grants → review items: accounts and open findings fetched together. */
  const buildBatch = async (batch: Document[]): Promise<ReviewItem[]> => {

    const [accountDocs, findingDocs] = await Promise.all([
      db.collection(C.accounts).find({ _id: { $in: batch.map((g) => g.accountId as ObjectId) } }, { projection: { username: 1 } }).toArray(),
      db
        .collection(C.findings)
        .find({ grantIds: { $in: batch.map((g) => g._id as ObjectId) }, status: "open" }, { projection: { type: 1, severity: 1, evidence: 1, grantIds: 1 } })
        .toArray(),
    ]);
    const accounts = new Map<string, string>();
    for (const a of accountDocs) accounts.set(a._id.toHexString(), a.username as string);

    const findingsByGrant = new Map<string, (ItemFinding & { _id: ObjectId })[]>();
    for (const f of findingDocs) {
      for (const gid of f.grantIds as ObjectId[]) {
        const k = gid.toHexString();
        let l = findingsByGrant.get(k);
        if (!l) findingsByGrant.set(k, (l = []));
        l.push({ _id: f._id, type: f.type as FindingType, severity: f.severity as Severity, evidence: f.evidence as Record<string, unknown> });
      }
    }

    const items: ReviewItem[] = [];
    for (const g of batch) {
      const subject = ids.get(g.identityId as ObjectId | undefined);
      if (kinds && (!subject || !kinds.has(subject.kind))) continue;
      const app = apps.get((g.appId as ObjectId).toHexString());
      const ent = ents.get((g.entitlementId as ObjectId).toHexString());
      if (!app || !ent) continue;

      const findings = findingsByGrant.get((g._id as ObjectId).toHexString()) ?? [];
      const risk = (ent.riskLevel as RiskLevel | undefined) ?? "low";
      const sensitive = Boolean(ent.sensitive);
      const r = route(ids, g.identityId as ObjectId | undefined, app.ownerIdentityId as ObjectId | undefined, campaign.fallbackReviewerId);
      const priority = priorityOf(findings);
      items.push({
        _id: new ObjectId(),
        campaignId: campaign._id,
        grantId: g._id as ObjectId,
        accountId: g.accountId as ObjectId,
        entitlementId: g.entitlementId as ObjectId,
        ...(g.identityId ? { identityId: g.identityId as ObjectId } : {}),
        appId: g.appId as ObjectId,
        ...(r.reviewerId ? { reviewerId: r.reviewerId } : {}),
        routing: { reason: r.reason, warnings: [] },
        status: "pending",
        riskScore: riskScore(findings, risk, sensitive),
        priority,
        findingIds: findings.map((f) => f._id),
        findingTypes: [...new Set(findings.map((f) => f.type))],
        recommendation: ruleRecommendation(findings),
        display: {
          identityName: subject?.displayName ?? accounts.get((g.accountId as ObjectId).toHexString()) ?? "unknown",
          ...(subject ? { identityKind: subject.kind } : {}),
          entitlementName: ent.name as string,
          entitlementRisk: risk,
          sensitive,
          appName: app.name as string,
          account: accounts.get((g.accountId as ObjectId).toHexString()) ?? "",
        },
      });
      counts.items++;
      if (priority === "attention") counts.attention++;
      if (!r.reviewerId) counts.unassigned++;
    }
    return items;
  };

  // Generation is round-trip bound, so it runs as parallel workers over _id ranges of the
  // grants, each overlapping its insert with reading the next batch (docs/benchmark.md).
  const ranges = await idRanges(db, grantFilter, 48);
  const worker = async () => {
    for (let range = ranges.shift(); range; range = ranges.shift()) {
      const cursor = db
        .collection(C.grants)
        .find({ ...grantFilter, _id: range }, { projection: { accountId: 1, entitlementId: 1, identityId: 1, appId: 1 } });
      let inserting: Promise<void> = Promise.resolve();
      for await (const batch of batches(cursor, batchSize)) {
        const items = await buildBatch(batch);
        await inserting;
        inserting = insertIgnoringDuplicates(db, items);
      }
      await inserting;
    }
  };
  await Promise.all(Array.from({ length: GENERATION_WORKERS }, worker));
  return counts;
}

const GENERATION_WORKERS = 6;

/**
 * Splits the grants matching a filter into contiguous _id ranges by creation
 * time (ObjectIds start with a timestamp), for workers to pull from a queue.
 * Uneven ranges are fine: there are many more ranges than workers.
 */
async function idRanges(db: Db, filter: Document, n: number): Promise<{ $gte: ObjectId; $lte?: ObjectId; $lt?: ObjectId }[]> {
  const grants = db.collection(C.grants);
  const [first] = await grants.find(filter, { projection: { _id: 1 } }).sort({ _id: 1 }).limit(1).toArray();
  const [last] = await grants.find(filter, { projection: { _id: 1 } }).sort({ _id: -1 }).limit(1).toArray();
  if (!first || !last) return [];
  const lo = first._id.getTimestamp().getTime() / 1000;
  const hi = last._id.getTimestamp().getTime() / 1000;
  const step = Math.max(1, Math.ceil((hi - lo + 1) / n));
  const out: { $gte: ObjectId; $lte?: ObjectId; $lt?: ObjectId }[] = [];
  for (let t = lo; t <= hi; t += step) {
    const start = t === lo ? first._id : ObjectId.createFromTime(t);
    out.push(t + step > hi ? { $gte: start, $lte: last._id } : { $gte: start, $lt: ObjectId.createFromTime(t + step) });
  }
  return out;
}

/** Re-running generation for a campaign is safe: items that exist already are skipped. */
async function insertIgnoringDuplicates(db: Db, items: ReviewItem[]): Promise<void> {
  if (items.length === 0) return;
  try {
    await db.collection<ReviewItem>(C.reviewItems).insertMany(items, { ordered: false });
  } catch (err) {
    const dupOnly =
      err instanceof MongoBulkWriteError &&
      (Array.isArray(err.writeErrors) ? err.writeErrors : [err.writeErrors]).every((e) => e.code === 11000);
    if (!dupOnly) throw err;
  }
}
