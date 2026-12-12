/**
 * Seeds a synthetic company through the real sync engine, then (optionally)
 * runs the risk engine.
 *
 *   npm run seed -- --scale small            # ~4k people, 30 apps
 *   npm run seed -- --scale full --risk      # 40k people, 10k NHIs, 200 apps, ~1M grants
 *   npm run seed -- --scale tiny --reset     # drop the database first
 *   npm run seed -- --memory --risk          # throwaway in-memory MongoDB: no install needed
 *   npm run seed -- --memory --risk --campaign  # also generate a campaign over every grant
 */
import { parseArgs } from "node:util";
import { loadConfig } from "../src/config.js";
import { connectMongo } from "../src/db/mongo.js";
import { C } from "../src/db/collections.js";
import { runRiskEngine } from "../src/risk/engine.js";
import { createCampaign } from "../src/review/campaigns.js";
import { campaignMetrics } from "../src/review/metrics.js";
import { seedWorld } from "../src/synthetic/seed.js";
import { SCALES, type Scale } from "../src/synthetic/world.js";

const { values } = parseArgs({
  options: {
    scale: { type: "string", default: "small" },
    seed: { type: "string", default: "42" },
    now: { type: "string" },
    concurrency: { type: "string", default: "8" },
    reset: { type: "boolean", default: false },
    risk: { type: "boolean", default: false },
    campaign: { type: "boolean", default: false },
    memory: { type: "boolean", default: false },
  },
});

const scale = values.scale as Scale;
if (!(scale in SCALES)) {
  console.error(`--scale must be one of ${Object.keys(SCALES).join(", ")}`);
  process.exit(2);
}

const config = loadConfig();
// --memory: a throwaway MongoDB (dev dependency), for trying Attest without installing anything.
const memory = values.memory
  ? await (await import("mongodb-memory-server")).MongoMemoryServer.create()
  : undefined;
const { client, db } = await connectMongo(memory?.getUri() ?? config.MONGO_URL, config.MONGO_DB);
try {
  if (values.reset) {
    console.log(`dropping database ${config.MONGO_DB}`);
    await db.dropDatabase();
  }
  const now = values.now ?? new Date().toISOString().slice(0, 10) + "T00:00:00.000Z";
  const params = { seed: Number(values.seed), now, ...SCALES[scale] };
  console.log(`seeding ${scale}:`, params);

  const result = await seedWorld(db, params, { concurrency: Number(values.concurrency), log: (m) => console.log(m) });
  const failed = result.runs.filter((r) => r.status !== "succeeded");
  console.log(`seeded in ${result.seconds.toFixed(1)} s`, result.counts);
  if (failed.length > 0) console.warn(`${failed.length} sync runs did not succeed`, failed);

  if (values.risk) {
    const t0 = performance.now();
    const run = await runRiskEngine(db, { now: new Date(now), log: (m) => console.log(`  ${m}`) });
    console.log(`risk run ${run.status} in ${Math.round(performance.now() - t0)} ms`);
    const bySeverity = await db
      .collection(C.findings)
      .aggregate([{ $group: { _id: { type: "$type", severity: "$severity" }, n: { $sum: 1 } } }, { $sort: { "_id.type": 1, "_id.severity": 1 } }])
      .toArray();
    console.table(bySeverity.map((r) => ({ type: r._id.type, severity: r._id.severity, findings: r.n })));
  }

  // --campaign: review every live grant, to measure generation and routing.
  if (values.campaign) {
    const at = new Date(now);
    const c = await createCampaign(db, { name: "Everything", scope: {}, dueAt: new Date(at.getTime() + 30 * 86_400_000) }, { now: at });
    console.log(`campaign generated in ${c.generationMs} ms`, c.counts);
    const routing = await db
      .collection(C.reviewItems)
      .aggregate([{ $match: { campaignId: c._id } }, { $group: { _id: "$routing.reason", n: { $sum: 1 } } }, { $sort: { n: -1 } }])
      .toArray();
    console.table(routing.map((r) => ({ routedTo: r._id, items: r.n })));
    console.log((await campaignMetrics(db, c._id, at)).reviewers, "reviewers");
  }
} finally {
  await client.close();
  await memory?.stop();
}
