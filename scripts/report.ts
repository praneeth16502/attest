/**
 * Measures the numbers the README charts show, in one fresh run on a throwaway
 * in-memory MongoDB, and writes them to docs/results/metrics.json.
 * Costs nothing: no model calls. Re-render the charts with `npm run charts`.
 *
 *   npm run report                 # small synthetic company (~40k grants, ~1 min)
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { MongoMemoryServer } from "mongodb-memory-server";
import { C, type RiskRun } from "../src/db/collections.js";
import { connectMongo } from "../src/db/mongo.js";
import { ensureIndexes } from "../src/db/indexes.js";
import { runRiskEngine } from "../src/risk/engine.js";
import { createCampaign } from "../src/review/campaigns.js";
import { seedWorld } from "../src/synthetic/seed.js";
import { SCALES } from "../src/synthetic/world.js";

const NOW = "2026-12-01T00:00:00.000Z";
const mongod = await MongoMemoryServer.create();
const { client, db } = await connectMongo(mongod.getUri(), "report");
try {
  await ensureIndexes(db);
  console.log("seeding the small synthetic company…");
  const seeded = await seedWorld(db, { seed: 42, now: NOW, ...SCALES.small }, { concurrency: 8 });

  console.log("running the risk engine…");
  const t0 = performance.now();
  const run: RiskRun = await runRiskEngine(db, { now: new Date(NOW) });
  const riskMs = Math.round(performance.now() - t0);

  const findings = await db
    .collection(C.findings)
    .aggregate<{ _id: { type: string; severity: string }; n: number }>([{ $group: { _id: { type: "$type", severity: "$severity" }, n: { $sum: 1 } } }])
    .toArray();

  console.log("generating a campaign over every grant…");
  const campaign = await createCampaign(db, { name: "Everything", scope: {}, dueAt: new Date(Date.parse(NOW) + 30 * 864e5) }, { now: new Date(NOW) });
  const routing = await db
    .collection(C.reviewItems)
    .aggregate<{ _id: string; n: number }>([{ $match: { campaignId: campaign._id } }, { $group: { _id: "$routing.reason", n: { $sum: 1 } } }])
    .toArray();
  const reviewers = (await db.collection(C.reviewItems).distinct("reviewerId", { campaignId: campaign._id })).filter(Boolean).length;

  const evals = JSON.parse(await readFile("docs/evals/results.json", "utf8")) as { reports: unknown[] };
  const fullScale = JSON.parse(await readFile("docs/results/full-scale.json", "utf8")) as unknown;

  const metrics = {
    measuredAt: new Date().toISOString(),
    machine: `${process.platform} ${process.arch}, Node ${process.version}`,
    small: {
      scale: SCALES.small,
      seedSeconds: Math.round(seeded.seconds * 10) / 10,
      counts: seeded.counts,
      risk: { ms: riskMs, rules: run.rules },
      findings: findings.map((f) => ({ type: f._id.type, severity: f._id.severity, n: f.n })),
      campaign: {
        items: campaign.counts!.items,
        attention: campaign.counts!.attention,
        unassigned: campaign.counts!.unassigned,
        generationMs: campaign.generationMs,
        routing: Object.fromEntries(routing.map((r) => [r._id, r.n])),
        reviewers,
      },
    },
    fullScale,
    evals: evals.reports,
  };
  await mkdir("docs/results", { recursive: true });
  await writeFile("docs/results/metrics.json", JSON.stringify(metrics, null, 2));
  console.log("wrote docs/results/metrics.json", metrics.small.campaign, `risk ${riskMs} ms`);
} finally {
  await client.close();
  await mongod.stop();
}
