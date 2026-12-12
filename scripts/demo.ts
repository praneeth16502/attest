/**
 * The whole product on a laptop, with nothing installed but Node:
 * a throwaway MongoDB, a synthetic company synced through the real engine,
 * the risk engine, one review campaign, the API and the dashboard.
 *
 *   npm run demo                    # builds the dashboard, then http://localhost:3000
 *   npm run demo -- --scale tiny    # faster start (300 people)
 *   npm run demo -- --api-only      # for `npm run web` (Vite dev server with hot reload)
 *   npm run demo -- --password 'twelve chars+'   # require the admin sign-in, as production does
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { MongoMemoryServer } from "mongodb-memory-server";
import { randomBytes } from "node:crypto";
import { buildApp } from "../src/app.js";
import { hashPassword } from "../src/auth.js";
import { C } from "../src/db/collections.js";
import { connectMongo } from "../src/db/mongo.js";
import { ensureIndexes } from "../src/db/indexes.js";
import { runRiskEngine } from "../src/risk/engine.js";
import { createCampaign } from "../src/review/campaigns.js";
import { seedWorld } from "../src/synthetic/seed.js";
import { SCALES, type Scale } from "../src/synthetic/world.js";

const { values } = parseArgs({
  options: {
    scale: { type: "string", default: "small" },
    port: { type: "string", default: "3000" },
    "api-only": { type: "boolean", default: false },
    password: { type: "string" },
  },
});
const scale = values.scale as Scale;
if (!(scale in SCALES)) throw new Error(`--scale must be one of ${Object.keys(SCALES).join(", ")}`);

const webRoot = path.resolve("dist-web");
if (!values["api-only"] && !existsSync(path.join(webRoot, "index.html"))) {
  console.error("The dashboard isn't built. Run `npm run demo` (which builds it), or `npm run build:web` first.");
  process.exit(1);
}

const now = new Date();
const mongod = await MongoMemoryServer.create();
const { client, db } = await connectMongo(mongod.getUri(), "attest-demo");
await ensureIndexes(db);

console.log(`seeding the ${scale} synthetic company through the sync engine…`);
const seeded = await seedWorld(db, { seed: 42, now: now.toISOString(), ...SCALES[scale] }, { concurrency: 8 });
console.log(`  ${seeded.counts.grants?.toLocaleString()} grants in ${seeded.seconds.toFixed(1)} s`);

const run = await runRiskEngine(db, { now });
console.log(`risk engine: ${Object.values(run.rules).reduce((a, r) => a + r.findings, 0).toLocaleString()} findings`);

const quarter = `Q${Math.floor(now.getMonth() / 3) + 1} ${now.getFullYear()}`;
const campaign = await createCampaign(db, { name: `${quarter} access review`, scope: {}, dueAt: new Date(now.getTime() + 21 * 864e5) }, { now });
console.log(`campaign: ${campaign.counts!.items.toLocaleString()} items, ${campaign.counts!.attention.toLocaleString()} need attention`);

const auth = values.password ? { passwordHash: await hashPassword(values.password), sessionSecret: randomBytes(32).toString("base64url") } : undefined;
const app = buildApp({ logLevel: "warn", db, ...(values["api-only"] ? {} : { webRoot }), ...(auth ? { auth } : {}) });
await app.listen({ port: Number(values.port), host: "127.0.0.1" });

const [busiest] = await db
  .collection(C.reviewItems)
  .aggregate([
    { $match: { campaignId: campaign._id, reviewerId: { $exists: true }, priority: "attention" } },
    { $group: { _id: "$reviewerId", n: { $sum: 1 } } },
    { $sort: { n: -1 } },
    { $limit: 1 },
  ])
  .toArray();
const reviewer = busiest ? await db.collection(C.identities).findOne({ _id: busiest._id }) : null;
console.log(`\nAttest is running: http://localhost:${values.port}${values["api-only"] ? " (API only)" : ""}`);
if (reviewer) console.log(`Busiest reviewer: ${reviewer.displayName as string} (${busiest!.n} items need attention)`);
console.log("Press Ctrl+C to stop. Everything is in memory and disappears when you do.");

async function stop() {
  await app.close();
  await client.close();
  await mongod.stop();
  process.exit(0);
}
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
