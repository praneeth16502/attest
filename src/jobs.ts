/**
 * Scheduled jobs, compiled into the production image (scripts/ are dev-only):
 *
 *   node --import ./dist/telemetry.js dist/jobs.js risk         # nightly risk run
 *   node --import ./dist/telemetry.js dist/jobs.js reset-demo   # rebuild the public demo
 *
 * `reset-demo` drops the database and rebuilds the hosted demo from scratch:
 * the synthetic company synced through the real engine, a risk run, and one
 * open campaign. Run nightly, so every visitor starts from the same clean state
 * whatever the last one decided.
 */
import { parseArgs } from "node:util";
import { loadConfig } from "./config.js";
import { ensureIndexes } from "./db/indexes.js";
import { connectMongo } from "./db/mongo.js";
import { createCampaign } from "./review/campaigns.js";
import { runRiskEngine } from "./risk/engine.js";
import { seedWorld } from "./synthetic/seed.js";
import { SCALES, type Scale } from "./synthetic/world.js";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { scale: { type: "string", default: "small" } } });
const job = positionals[0];
const log = (msg: string) => console.log(JSON.stringify({ time: new Date().toISOString(), job, msg }));

if (job !== "risk" && job !== "reset-demo") {
  console.error(`unknown job "${job ?? ""}": use risk or reset-demo`);
  process.exit(2);
}

const config = loadConfig();
const { client, db } = await connectMongo(config.MONGO_URL, config.MONGO_DB);
let failed = false;
try {
  const now = new Date();
  if (job === "risk") {
    await ensureIndexes(db);
    const run = await runRiskEngine(db, { now, log });
    log(`risk run ${run.status}; resolved ${run.resolved ?? 0}`);
  } else {
    const scale = values.scale as Scale;
    if (!(scale in SCALES)) throw new Error(`--scale must be one of ${Object.keys(SCALES).join(", ")}`);
    await db.dropDatabase();
    await ensureIndexes(db);
    const seeded = await seedWorld(db, { seed: 42, now: now.toISOString(), ...SCALES[scale] }, { concurrency: 4 });
    log(`seeded ${seeded.counts.grants ?? 0} grants in ${seeded.seconds.toFixed(1)} s`);
    await runRiskEngine(db, { now, log });
    const quarter = `Q${Math.floor(now.getMonth() / 3) + 1} ${now.getFullYear()}`;
    const c = await createCampaign(db, { name: `${quarter} access review`, scope: {}, dueAt: new Date(now.getTime() + 21 * 864e5) }, { now });
    log(`campaign ready: ${c.counts!.items} items, ${c.counts!.attention} need attention`);
  }
} catch (err) {
  failed = true;
  console.error(err);
} finally {
  await client.close();
}
process.exitCode = failed ? 1 : 0;
