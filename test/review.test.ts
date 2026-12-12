import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MongoMemoryServer } from "mongodb-memory-server";
import { MongoClient, ObjectId, type Db } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { C, type Campaign, type Finding, type ReviewItem } from "../src/db/collections.js";
import { runRiskEngine } from "../src/risk/engine.js";
import { seedWorld } from "../src/synthetic/seed.js";
import { countWorkload, getWorkload, type ReviewerWorkload } from "../src/review/workload.js";
import { SCALES } from "../src/synthetic/world.js";

const NOW = new Date("2026-12-12T00:00:00.000Z");
const DAY = 86_400_000;

let mongod: MongoMemoryServer;
let client: MongoClient;
let db: Db;
let app: FastifyInstance;
let clock = NOW;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  client = await MongoClient.connect(mongod.getUri());
  db = client.db("review");
  await seedWorld(db, { seed: 42, now: NOW.toISOString(), ...SCALES.tiny }, { concurrency: 4 });
  // The tiny company may have no SoD conflicts; give two vendor creators payment approval too.
  const approve = await db.collection(C.entitlements).findOne({ externalId: "payment-approve" });
  const creators = await db
    .collection(C.grants)
    .aggregate([
      { $lookup: { from: C.entitlements, localField: "entitlementId", foreignField: "_id", as: "e" } },
      { $match: { "e.externalId": "vendor-create", identityId: { $exists: true } } },
      { $limit: 2 },
    ])
    .toArray();
  for (const g of creators) {
    await db.collection(C.grants).insertOne({
      accountId: g.accountId,
      entitlementId: approve!._id,
      identityId: g.identityId,
      appId: g.appId,
      source: "direct",
      sourceHash: "test",
    });
  }
  await runRiskEngine(db, { now: NOW });
  app = buildApp({ db, now: () => clock });
  await app.ready();
}, 180_000);

afterAll(async () => {
  await app?.close();
  await client?.close();
  await mongod?.stop();
});

const as = (user: ObjectId | undefined) => (user ? { "x-attest-user": user.toHexString() } : {});

async function newCampaign(body: Record<string, unknown> = {}): Promise<Campaign> {
  const res = await app.inject({
    method: "POST",
    url: "/api/campaigns",
    payload: { name: "Q4 review", dueAt: new Date(NOW.getTime() + 30 * DAY).toISOString(), ...body },
  });
  expect(res.statusCode).toBe(201);
  return res.json();
}

const items = (campaignId: string | ObjectId) =>
  db.collection<ReviewItem>(C.reviewItems).find({ campaignId: new ObjectId(campaignId) }).toArray();

describe("campaign generation", () => {
  it("creates one routed, scored item per live grant, with attention items separated", async () => {
    const c = await newCampaign();
    const all = await items(c._id);
    expect(all).toHaveLength(await db.collection(C.grants).countDocuments({ missingSince: { $exists: false } }));
    expect(c.counts?.items).toBe(all.length);

    const attention = all.filter((i) => i.priority === "attention");
    expect(attention.length).toBeGreaterThan(0);
    expect(attention.length).toBeLessThan(all.length / 2); // most access is routine
    expect(Math.min(...attention.map((i) => i.riskScore))).toBeGreaterThan(Math.max(...all.filter((i) => i.priority === "routine").map((i) => i.riskScore)));

    // routing: never self-review, NHIs go to their owner, the chain is used
    for (const i of all) if (i.reviewerId && i.identityId) expect(i.reviewerId.equals(i.identityId)).toBe(false);
    const reasons = new Set(all.map((i) => i.routing.reason));
    expect(reasons).toContain("app_owner");
    expect(reasons).toContain("nhi_owner");
    expect(reasons).toContain("manager");
  });

  it("scopes by app and identity kind", async () => {
    const someApp = await db.collection(C.apps).findOne({ name: "Finance ERP" });
    const c = await newCampaign({ appIds: [someApp!._id.toHexString()], identityKinds: ["human"] });
    const all = await items(c._id);
    expect(all.length).toBeGreaterThan(0);
    expect(all.every((i) => i.appId.equals(someApp!._id) && i.display.identityKind === "human")).toBe(true);
  });
});

describe("review API", () => {
  it("serves a reviewer's queue riskiest first, with keyset pagination", async () => {
    const c = await newCampaign();
    const busiest = (
      await db
        .collection(C.reviewItems)
        .aggregate([{ $match: { campaignId: new ObjectId(c._id), reviewerId: { $exists: true } } }, { $group: { _id: "$reviewerId", n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 1 }])
        .toArray()
    )[0]!;
    const reviewer = busiest._id as ObjectId;

    const seen: ReviewItem[] = [];
    let after: string | undefined;
    do {
      const res = await app.inject({ method: "GET", url: `/api/campaigns/${c._id}/queue?limit=7${after ? `&after=${after}` : ""}`, headers: as(reviewer) });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      seen.push(...body.items);
      after = body.next;
    } while (after);

    expect(seen).toHaveLength(busiest.n);
    expect(new Set(seen.map((i) => String(i._id))).size).toBe(seen.length); // no duplicates across pages
    const scores = seen.map((i) => i.riskScore);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
  });

  it("decides an item: only the reviewer, only once, and revoking creates a remediation task", async () => {
    const c = await newCampaign();
    const item = (await items(c._id)).find((i) => i.reviewerId && i.recommendation.value === "revoke")!;
    const stranger = new ObjectId();

    expect((await app.inject({ method: "GET", url: `/api/review-items/${item._id}`, headers: as(item.reviewerId) })).json().findings.length).toBeGreaterThan(0);
    clock = new Date(NOW.getTime() + 12_000); // 12 s later

    const denied = await app.inject({ method: "POST", url: `/api/review-items/${item._id}/decision`, headers: as(stranger), payload: { decision: "keep" } });
    expect(denied.statusCode).toBe(403);

    const ok = await app.inject({ method: "POST", url: `/api/review-items/${item._id}/decision`, headers: as(item.reviewerId), payload: { decision: "revoke" } });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().decision).toMatchObject({ msToDecide: 12_000, agreedWithRecommendation: true });
    expect(ok.json().remediationTask.dryRunPlan).toContain(item.display.entitlementName);

    const again = await app.inject({ method: "POST", url: `/api/review-items/${item._id}/decision`, headers: as(item.reviewerId), payload: { decision: "revoke" } });
    expect(again.statusCode).toBe(409);
    clock = NOW;
  });

  it("keeps an SoD conflict only with a time-boxed exemption, which reopens the finding when it expires", async () => {
    const c = await newCampaign();
    const sodItems = (await items(c._id)).filter((i) => i.findingTypes.includes("sod_conflict") && i.reviewerId);
    expect(sodItems.length).toBeGreaterThanOrEqual(2);
    const [withExemption, without] = sodItems as [ReviewItem, ReviewItem];
    const decideUrl = (i: ReviewItem) => `/api/review-items/${i._id}/decision`;

    const tooLong = await app.inject({
      method: "POST",
      url: decideUrl(withExemption),
      headers: as(withExemption.reviewerId),
      payload: { decision: "keep", exemption: { reason: "Quarter-end cover while the AP lead is on leave", expiresAt: new Date(NOW.getTime() + 400 * DAY) } },
    });
    expect(tooLong.statusCode).toBe(422);

    const kept = await app.inject({
      method: "POST",
      url: decideUrl(withExemption),
      headers: as(withExemption.reviewerId),
      payload: { decision: "keep", exemption: { reason: "Quarter-end cover while the AP lead is on leave", expiresAt: new Date(NOW.getTime() + 30 * DAY) } },
    });
    expect(kept.statusCode).toBe(201);
    const sodFindingId = kept.json().exemption.findingIds[0];
    const finding = () => db.collection<Finding>(C.findings).findOne({ _id: new ObjectId(sodFindingId) });
    expect((await finding())?.status).toBe("exempted");

    // the next risk run keeps it exempted...
    await runRiskEngine(db, { now: new Date(NOW.getTime() + DAY) });
    expect((await finding())?.status).toBe("exempted");
    // ...until the exemption expires
    await runRiskEngine(db, { now: new Date(NOW.getTime() + 31 * DAY) });
    expect((await finding())?.status).toBe("open");

    // keeping one without an exemption is allowed but counted
    await app.inject({ method: "POST", url: decideUrl(without), headers: as(without.reviewerId), payload: { decision: "keep" } });
    const metrics = (await app.inject({ method: "GET", url: `/api/campaigns/${c._id}/metrics` })).json();
    expect(metrics.sodCertifiedWithoutExemption).toBe(1);
    expect(metrics.decisions.keep).toBe(2);
    expect(metrics.rubberStampRate).toBe(1); // both kept without ever opening the item
    expect(metrics.disagreementRate).toBe(1); // the rules said revoke
  });

  it("flags a likely wrong approver on reassignment unless forced", async () => {
    const c = await newCampaign();
    const item = (await items(c._id)).find((i) => i.reviewerId && i.identityId)!;
    // someone with no relationship: a person with no account in this app who isn't the owner or manager
    const accountsInApp = await db.collection(C.accounts).distinct("identityId", { appId: item.appId });
    const outsider = await db.collection(C.identities).findOne({ kind: "human", status: "active", _id: { $nin: accountsInApp } });

    const refused = await app.inject({ method: "POST", url: `/api/review-items/${item._id}/reassign`, payload: { reviewerId: outsider!._id.toHexString() } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: "likely_wrong_approver", warnings: ["no_relationship"] });

    const self = await app.inject({ method: "POST", url: `/api/review-items/${item._id}/reassign`, payload: { reviewerId: item.identityId!.toHexString() } });
    expect(self.json().warnings).toContain("self_review");

    const forced = await app.inject({ method: "POST", url: `/api/review-items/${item._id}/reassign`, payload: { reviewerId: outsider!._id.toHexString(), force: true } });
    expect(forced.statusCode).toBe(200);
    expect(forced.json().item.routing).toEqual({ reason: "reassigned", warnings: ["no_relationship"] });
  });

  it("lists reviewers by risk left, filters the queue by priority, and searches people", async () => {
    const c = await newCampaign();
    const all = await items(c._id);
    const reviewers = (await app.inject({ method: "GET", url: `/api/campaigns/${c._id}/reviewers` })).json() as {
      reviewerId: string;
      name: string;
      total: number;
      pending: number;
      attentionPending: number;
    }[];
    expect(reviewers.reduce((s, r) => s + r.total, 0)).toBe(all.length);
    expect(reviewers.every((r) => r.name.length > 0)).toBe(true);
    for (let i = 1; i < reviewers.length; i++) expect(reviewers[i - 1]!.attentionPending).toBeGreaterThanOrEqual(reviewers[i]!.attentionPending);

    const busiest = reviewers.find((r) => r.reviewerId !== "unassigned" && r.attentionPending > 0)!;
    const q = (await app.inject({ method: "GET", url: `/api/campaigns/${c._id}/queue?priority=attention&limit=200`, headers: { "x-attest-user": busiest.reviewerId } })).json();
    expect(q.items.length).toBe(busiest.attentionPending);
    expect(q.items.every((x: ReviewItem) => x.priority === "attention")).toBe(true);

    const someone = all.find((x) => x.reviewerId)!;
    const person = await db.collection(C.identities).findOne({ _id: someone.reviewerId! });
    const found = (await app.inject({ method: "GET", url: `/api/identities?q=${encodeURIComponent(person!.displayName)}` })).json();
    expect(found.some((p: { _id: string }) => p._id === person!._id.toHexString())).toBe(true);
    expect((await app.inject({ method: "GET", url: `/api/identities?q=${encodeURIComponent("(.*[")}` })).statusCode).toBe(200);
  });

  it("keeps per-reviewer counters equal to a recount through decisions and reassignments", async () => {
    const c = await newCampaign();
    const id = new ObjectId(c._id);
    const pending = (await items(c._id)).filter((x) => x.reviewerId && x.status === "pending");
    const attention = pending.filter((x) => x.priority === "attention").slice(0, 3);
    const routine = pending.filter((x) => x.priority === "routine").slice(0, 3);
    for (const it of [...attention.slice(0, 2), ...routine.slice(0, 2)]) {
      expect((await app.inject({ method: "POST", url: `/api/review-items/${it._id}/decision`, headers: as(it.reviewerId), payload: { decision: "revoke" } })).statusCode).toBe(201);
    }
    const target = pending.find((x) => !x.reviewerId!.equals(attention[2]!.reviewerId!))!.reviewerId!;
    for (const it of [attention[2]!, routine[2]!]) {
      const res = await app.inject({ method: "POST", url: `/api/review-items/${it._id}/reassign`, payload: { reviewerId: target.toHexString(), force: true } });
      expect(res.statusCode).toBe(200);
    }
    const key = (r: ReviewerWorkload) => `${r.reviewerId?.toHexString() ?? "-"} ${r.total} ${r.pending} ${r.attentionPending}`;
    const stored = (await getWorkload(db, id)).filter((r) => r.total > 0).map(key).sort();
    const recount = (await countWorkload(db, id)).map(key).sort();
    expect(stored).toEqual(recount);

    const m = (await app.inject({ method: "GET", url: `/api/campaigns/${c._id}/metrics` })).json();
    expect(m.items.decided).toBe(4);
    expect(m.items.attentionPending).toBe(c.counts!.attention - 2);
  });

  it("serves the dashboard for app routes and JSON 404s under /api", async () => {
    const dir = await mkdtemp(join(tmpdir(), "attest-web-"));
    await writeFile(join(dir, "index.html"), "<!doctype html><title>Attest</title>");
    const web = buildApp({ db, now: () => clock, webRoot: dir });
    await web.ready();
    const page = await web.inject({ method: "GET", url: "/campaigns/whatever" });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("<title>Attest</title>");
    const missing = await web.inject({ method: "GET", url: "/api/nope" });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers["content-type"]).toContain("application/json");
    await web.close();
  });

  it("validates input", async () => {
    expect((await app.inject({ method: "GET", url: "/api/campaigns/not-an-id" })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/campaigns", payload: { name: "x", dueAt: "2020-01-01" } })).statusCode).toBe(422);
    const c = await newCampaign();
    expect((await app.inject({ method: "GET", url: `/api/campaigns/${c._id}/queue` })).statusCode).toBe(400); // no acting user
  });
});
