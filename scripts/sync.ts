/**
 * Runs one sync end to end, in one process: registers the connector if needed,
 * starts its worker, kicks off a run, waits for it and prints the summary.
 *
 *   GITHUB_TOKEN=...                 npm run sync -- github --org my-org
 *   GOOGLE_SERVICE_ACCOUNT_FILE=...  npm run sync -- google_workspace --admin-email admin@acme.com
 *   SLACK_BOT_TOKEN=...              npm run sync -- slack --workspace acme
 */
import { parseArgs } from "node:util";
import { Redis } from "ioredis";
import { ObjectId } from "mongodb";
import { loadConfig } from "../src/config.js";
import { ConnectorRegistry } from "../src/connectors/registry.js";
import { C, type App, type ConnectorType, type Connector as ConnectorDoc, type SyncRun } from "../src/db/collections.js";
import { ensureIndexes } from "../src/db/indexes.js";
import { connectMongo } from "../src/db/mongo.js";
import { SyncQueues } from "../src/queue/index.js";
import { SyncEngine } from "../src/sync/engine.js";
import { startSyncWorker } from "../src/sync/worker.js";

const USAGE = `usage:
  npm run sync -- github --org <org>
  npm run sync -- google_workspace --admin-email <admin@domain>
  npm run sync -- slack --workspace <name>
options: --mode full|incremental`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    org: { type: "string" },
    "admin-email": { type: "string" },
    workspace: { type: "string" },
    mode: { type: "string", default: "full" },
  },
});

/** Which app this is (its stable key) and the connector's non-secret settings. */
function target(): { type: ConnectorType; key: string; name: string; config: Record<string, string> } | undefined {
  switch (positionals[0]) {
    case "github":
      return values.org ? { type: "github", key: `github:${values.org}`, name: `GitHub ${values.org}`, config: { org: values.org } } : undefined;
    case "google_workspace": {
      const admin = values["admin-email"];
      const domain = admin?.split("@")[1];
      return admin && domain
        ? { type: "google_workspace", key: `gws:${domain}`, name: `Google Workspace ${domain}`, config: { adminEmail: admin } }
        : undefined;
    }
    case "slack":
      return values.workspace
        ? { type: "slack", key: `slack:${values.workspace}`, name: `Slack ${values.workspace}`, config: {} }
        : undefined;
    default:
      return undefined;
  }
}

const t = target();
if (!t) {
  console.error(USAGE);
  process.exit(2);
}

const config = loadConfig();
const { client, db } = await connectMongo(config.MONGO_URL, config.MONGO_DB);
await ensureIndexes(db);
const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });

// Register the app + connector once; later runs reuse them.
const app = await db.collection<App>(C.apps).findOneAndUpdate(
  { key: t.key },
  { $setOnInsert: { _id: new ObjectId(), key: t.key, name: t.name, connectorType: t.type } },
  { upsert: true, returnDocument: "after" },
);
const connector = await db.collection<ConnectorDoc>(C.connectors).findOneAndUpdate(
  { appId: app!._id },
  { $setOnInsert: { _id: new ObjectId(), appId: app!._id, type: t.type }, $set: { config: t.config } },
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
console.log(`sync run ${runId.toHexString()} started for ${t.key}`);

let run: SyncRun | null = null;
for (;;) {
  run = await db.collection<SyncRun>(C.syncRuns).findOne({ _id: runId });
  if (!run || run.status !== "running") break;
  await new Promise((r) => setTimeout(r, 1000));
}

console.log(
  JSON.stringify(
    { status: run?.status, seconds: (Date.now() - started) / 1000, resources: run?.resources, counts: run?.counts, tombstoned: run?.tombstoned },
    null,
    2,
  ),
);

await worker.close();
await queues.close();
await Promise.allSettled([redis.quit(), client.close()]);
process.exit(run?.status === "succeeded" ? 0 : 1);
