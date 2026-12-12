/**
 * Runs one sync end to end, in one process: registers the connector if needed,
 * starts its worker, kicks off a run, waits for it and prints the summary.
 *
 *   GITHUB_TOKEN=... npm run sync -- --github-org my-org
 */
import { parseArgs } from "node:util";
import { Redis } from "ioredis";
import { ObjectId } from "mongodb";
import { loadConfig } from "../src/config.js";
import { ConnectorRegistry } from "../src/connectors/registry.js";
import { C, type App, type Connector as ConnectorDoc, type SyncRun } from "../src/db/collections.js";
import { ensureIndexes } from "../src/db/indexes.js";
import { connectMongo } from "../src/db/mongo.js";
import { SyncQueues } from "../src/queue/index.js";
import { SyncEngine } from "../src/sync/engine.js";
import { startSyncWorker } from "../src/sync/worker.js";

const { values } = parseArgs({
  options: {
    "github-org": { type: "string" },
    mode: { type: "string", default: "full" },
  },
});
const org = values["github-org"];
if (!org) {
  console.error("usage: npm run sync -- --github-org <org> [--mode full|incremental]");
  process.exit(2);
}

const config = loadConfig();
const { client, db } = await connectMongo(config.MONGO_URL, config.MONGO_DB);
await ensureIndexes(db);
const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });

// Register the app + connector once; later runs reuse them.
const appKey = `github:${org}`;
const app = await db.collection<App>(C.apps).findOneAndUpdate(
  { key: appKey },
  { $setOnInsert: { _id: new ObjectId(), key: appKey, name: `GitHub ${org}`, connectorType: "github" } },
  { upsert: true, returnDocument: "after" },
);
const connector = await db.collection<ConnectorDoc>(C.connectors).findOneAndUpdate(
  { appId: app!._id },
  { $setOnInsert: { _id: new ObjectId(), appId: app!._id, type: "github", config: { org } } },
  { upsert: true, returnDocument: "after" },
);
const connectorId = connector!._id;

const queues = new SyncQueues(redis);
const registry = new ConnectorRegistry(db);
const engine = new SyncEngine({ db, enqueue: (job) => queues.enqueue(job), loadConnector: (id) => registry.load(id) });
const worker = startSyncWorker({
  connection: redis,
  engine,
  connectorId: connectorId.toHexString(),
  log: (msg, extra) => console.log(msg, extra ?? ""),
});

const started = Date.now();
const runId = await engine.startRun(connectorId, values.mode === "incremental" ? "incremental" : "full");
console.log(`sync run ${runId.toHexString()} started for ${appKey}`);

let run: SyncRun | null = null;
for (;;) {
  run = await db.collection<SyncRun>(C.syncRuns).findOne({ _id: runId });
  if (!run || run.status !== "running") break;
  await new Promise((r) => setTimeout(r, 1000));
}

console.log(JSON.stringify({ status: run?.status, seconds: (Date.now() - started) / 1000, resources: run?.resources, counts: run?.counts, tombstoned: run?.tombstoned }, null, 2));

await worker.close();
await queues.close();
await Promise.allSettled([redis.quit(), client.close()]);
process.exit(run?.status === "succeeded" ? 0 : 1);
