import type { FastifyInstance, FastifyRequest } from "fastify";
import { ObjectId, type Db, type Filter } from "mongodb";
import { z } from "zod";
import { C, type App, type Campaign, type Finding, type RemediationTask, type ReviewItem } from "../db/collections.js";
import { createCampaign } from "../review/campaigns.js";
import { ReviewError, decide, getCampaign, getItem, openItem, reassign } from "../review/decisions.js";
import { campaignMetrics } from "../review/metrics.js";

const objectId = z.string().refine((s) => ObjectId.isValid(s) && s.length === 24, "must be a 24-character hex id").transform((s) => new ObjectId(s));
const idParams = z.object({ id: objectId });

/**
 * Who is acting. Until admin login lands (Day 13), the dashboard sends the
 * reviewer's identity id in `x-attest-user`. This is a demo affordance, not auth.
 */
function actor(req: FastifyRequest): ObjectId {
  const raw = req.headers["x-attest-user"];
  const parsed = objectId.safeParse(Array.isArray(raw) ? raw[0] : raw);
  if (!parsed.success) throw new ReviewError(400, "missing_actor", "send the acting identity id in the x-attest-user header");
  return parsed.data;
}

const QueueCursor = z.object({ s: z.number(), id: z.string() });
const encodeCursor = (item: ReviewItem) => Buffer.from(JSON.stringify({ s: item.riskScore, id: item._id.toHexString() })).toString("base64url");
function decodeCursor(s: string) {
  try {
    return QueueCursor.parse(JSON.parse(Buffer.from(s, "base64url").toString()));
  } catch {
    throw new ReviewError(400, "bad_cursor", "invalid cursor");
  }
}

export async function reviewRoutes(app: FastifyInstance, opts: { db: Db; now?: () => Date }): Promise<void> {
  const { db } = opts;
  const now = opts.now ?? (() => new Date());

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ReviewError) {
      return reply.code(err.status).send({ error: err.code, message: err.message, ...err.details });
    }
    if (err instanceof z.ZodError) {
      return reply.code(400).send({ error: "invalid_request", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
    }
    app.log.error(err);
    return reply.code(500).send({ error: "internal_error" });
  });

  // ------------------------------------------------------------ campaigns

  app.post("/campaigns", async (req, reply) => {
    const body = z
      .object({
        name: z.string().min(1).max(200),
        appIds: z.array(objectId).optional(),
        identityKinds: z.array(z.enum(["human", "service", "agent", "bot"])).optional(),
        dueAt: z.coerce.date(),
        fallbackReviewerId: objectId.optional(),
      })
      .parse(req.body);
    if (body.dueAt <= now()) throw new ReviewError(422, "bad_due_date", "dueAt must be in the future");
    const campaign = await createCampaign(
      db,
      {
        name: body.name,
        scope: { ...(body.appIds ? { appIds: body.appIds } : {}), ...(body.identityKinds ? { identityKinds: body.identityKinds } : {}) },
        dueAt: body.dueAt,
        ...(body.fallbackReviewerId ? { fallbackReviewerId: body.fallbackReviewerId } : {}),
      },
      { now: now() },
    );
    return reply.code(201).send(campaign);
  });

  app.get("/campaigns", async () => db.collection<Campaign>(C.campaigns).find().sort({ createdAt: -1 }).limit(100).toArray());

  app.get("/campaigns/:id", async (req) => getCampaign(db, idParams.parse(req.params).id));

  app.get("/campaigns/:id/metrics", async (req) => campaignMetrics(db, idParams.parse(req.params).id, now()));

  /** Reviewers in a campaign with their workload, busiest-with-risk first: the dashboard's "acting as" list. */
  app.get("/campaigns/:id/reviewers", async (req) => {
    const { id } = idParams.parse(req.params);
    const rows = await db
      .collection(C.reviewItems)
      .aggregate<{ _id: ObjectId | null; total: number; pending: number; attentionPending: number }>([
        { $match: { campaignId: id } },
        {
          $group: {
            _id: { $ifNull: ["$reviewerId", null] },
            total: { $sum: 1 },
            pending: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } },
            attentionPending: { $sum: { $cond: [{ $and: [{ $eq: ["$status", "pending"] }, { $eq: ["$priority", "attention"] }] }, 1, 0] } },
          },
        },
        { $sort: { attentionPending: -1, pending: -1 } },
        { $limit: 200 },
      ])
      .toArray();
    const people = await db
      .collection(C.identities)
      .find({ _id: { $in: rows.flatMap((r) => (r._id ? [r._id] : [])) } }, { projection: { displayName: 1, email: 1, department: 1 } })
      .toArray();
    const byId = new Map(people.map((p) => [p._id.toHexString(), p]));
    return rows.map((r) => {
      const p = r._id ? byId.get(r._id.toHexString()) : undefined;
      return {
        reviewerId: r._id ? r._id.toHexString() : "unassigned",
        name: r._id ? ((p?.displayName as string | undefined) ?? "Unknown") : "Unassigned queue",
        email: (p?.email as string | undefined) ?? null,
        department: (p?.department as string | undefined) ?? null,
        total: r.total,
        pending: r.pending,
        attentionPending: r.attentionPending,
      };
    });
  });

  /**
   * A reviewer's queue, riskiest first, keyset-paginated. Served from one index
   * ({campaignId, reviewerId, status, riskScore, _id}) with no joins: the display
   * fields were copied onto items at generation time.
   * `reviewer=unassigned` lists the campaign's unassigned queue.
   */
  app.get("/campaigns/:id/queue", async (req) => {
    const { id } = idParams.parse(req.params);
    const q = z
      .object({
        reviewer: z.union([z.literal("unassigned"), objectId]).optional(),
        status: z.enum(["pending", "decided"]).default("pending"),
        priority: z.enum(["attention", "routine"]).optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
        after: z.string().optional(),
      })
      .parse(req.query);
    const reviewer = q.reviewer ?? actor(req);
    const filter: Filter<ReviewItem> = {
      campaignId: id,
      reviewerId: reviewer === "unassigned" ? { $exists: false } : reviewer,
      status: q.status,
      ...(q.priority ? { priority: q.priority } : {}),
    };
    if (q.after) {
      const c = decodeCursor(q.after);
      filter.$or = [{ riskScore: { $lt: c.s } }, { riskScore: c.s, _id: { $gt: new ObjectId(c.id) } }];
    }
    const items = await db
      .collection<ReviewItem>(C.reviewItems)
      .find(filter, { projection: { findingIds: 0 } })
      .sort({ riskScore: -1, _id: 1 })
      .limit(q.limit + 1)
      .toArray();
    const page = items.slice(0, q.limit);
    const last = page[page.length - 1];
    return { items: page, ...(items.length > q.limit && last ? { next: encodeCursor(last) } : {}) };
  });

  // -------------------------------------------------------- review items

  /** Item detail with its findings' evidence. Opening it as the reviewer starts the decision timer. */
  app.get("/review-items/:id", async (req) => {
    const { id } = idParams.parse(req.params);
    // Anyone can look; only the assigned reviewer opening it starts the decision timer.
    const viewer = objectId.safeParse(req.headers["x-attest-user"]);
    const item = viewer.success ? await openItem(db, id, viewer.data, now()) : await getItem(db, id);
    const findings = await db
      .collection<Finding>(C.findings)
      .find({ _id: { $in: item.findingIds } }, { projection: { type: 1, severity: 1, evidence: 1, status: 1, detectedAt: 1 } })
      .toArray();
    return { item, findings };
  });

  app.post("/review-items/:id/decision", async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const body = z
      .object({
        decision: z.enum(["keep", "revoke", "downscope"]),
        comment: z.string().max(2000).optional(),
        exemption: z.object({ reason: z.string().max(2000), expiresAt: z.coerce.date() }).optional(),
      })
      .parse(req.body);
    const result = await decide(
      db,
      {
        itemId: id,
        actorId: actor(req),
        decision: body.decision,
        ...(body.comment ? { comment: body.comment } : {}),
        ...(body.exemption ? { exemption: body.exemption } : {}),
      },
      now(),
    );
    return reply.code(201).send(result);
  });

  app.post("/review-items/:id/reassign", async (req) => {
    const { id } = idParams.parse(req.params);
    const body = z.object({ reviewerId: objectId, force: z.boolean().default(false) }).parse(req.body);
    return reassign(db, { itemId: id, reviewerId: body.reviewerId, force: body.force });
  });

  // ------------------------------------------------------------- other

  /** People search for the reassign picker: active humans by name or email. */
  app.get("/identities", async (req) => {
    const q = z.object({ q: z.string().trim().min(2).max(100) }).parse(req.query);
    const pattern = new RegExp(q.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    return db
      .collection(C.identities)
      .find({ kind: "human", status: "active", $or: [{ displayName: pattern }, { email: pattern }] }, { projection: { displayName: 1, email: 1, department: 1 } })
      .limit(10)
      .toArray();
  });

  app.get("/remediation-tasks", async (req) => {
    const q = z.object({ status: z.enum(["open", "done", "cancelled"]).default("open"), limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
    return db.collection<RemediationTask>(C.remediationTasks).find({ status: q.status }).sort({ createdAt: 1 }).limit(q.limit).toArray();
  });

  /** Set an app's owner: the default reviewer for its access. */
  app.patch("/apps/:id", async (req) => {
    const { id } = idParams.parse(req.params);
    const body = z.object({ ownerIdentityId: objectId }).parse(req.body);
    const res = await db.collection<App>(C.apps).findOneAndUpdate({ _id: id }, { $set: { ownerIdentityId: body.ownerIdentityId } }, { returnDocument: "after" });
    if (!res) throw new ReviewError(404, "not_found", "app not found");
    return res;
  });
}
