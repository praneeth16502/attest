/**
 * Runs the risk engine over whatever is in the database and prints per-rule
 * counts and timings.
 *
 *   npm run risk
 *   npm run risk -- --now 2026-12-12   # evaluate as of a date (match the seed's)
 */
import { parseArgs } from "node:util";
import { loadConfig } from "../src/config.js";
import { C } from "../src/db/collections.js";
import { ensureIndexes } from "../src/db/indexes.js";
import { connectMongo } from "../src/db/mongo.js";
import { runRiskEngine } from "../src/risk/engine.js";

const { values } = parseArgs({ options: { now: { type: "string" } } });

const config = loadConfig();
const { client, db } = await connectMongo(config.MONGO_URL, config.MONGO_DB);
try {
  await ensureIndexes(db);
  const now = values.now ? new Date(values.now) : new Date();
  const t0 = performance.now();
  const run = await runRiskEngine(db, { now, log: (m) => console.log(m) });
  console.log(`risk run ${run.status} in ${Math.round(performance.now() - t0)} ms; resolved ${run.resolved ?? 0}`);

  const bySeverity = await db
    .collection(C.findings)
    .aggregate([{ $match: { status: "open" } }, { $group: { _id: { type: "$type", severity: "$severity" }, n: { $sum: 1 } } }, { $sort: { "_id.type": 1, "_id.severity": 1 } }])
    .toArray();
  console.table(bySeverity.map((r) => ({ type: r._id.type, severity: r._id.severity, open: r.n })));
} finally {
  await client.close();
}
