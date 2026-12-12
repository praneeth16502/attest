import { Redis } from "ioredis";
import { MongoMemoryServer } from "mongodb-memory-server";
import { MongoClient, ObjectId, type Db } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Worker } from "bullmq";
import { C, type Connector as ConnectorDoc, type SyncRun } from "../src/db/collections.js";
import { ensureIndexes } from "../src/db/indexes.js";
import { RateLimitedError, type Connector, type ListOptions, type Page, type SourceUser } from "../src/connectors/types.js";
import { SyncQueues, type SyncPageJob } from "../src/queue/index.js";
import { SyncEngine } from "../src/sync/engine.js";
import { startSyncWorker } from "../src/sync/worker.js";

/**
 * End to end through real BullMQ + Redis. Runs in CI (which provides Redis);
 * skipped locally unless REDIS_URL is set.
 */
const REDIS_URL = process.env.REDIS_URL;

/** Rate-limits the first users call, then serves three pages of users. */
class FlakyConnector implements Connector {
  readonly type = "synthetic" as const;
  readonly capabilities = { incremental: false, lastLogin: false, grantLastUsed: false, nonHumanIdentities: false };
  rateLimitedOnce = false;
  listUsers = async (o: ListOptions): Promise<Page<SourceUser>> => {
    if (!this.rateLimitedOnce) {
      this.rateLimitedOnce = true;
      throw new RateLimitedError(300);
    }
    const n = Number(o.cursor ?? "0");
    return {
      items: [{ externalId: `u${n}`, username: `u${n}`, status: "active", raw: {} }],
      ...(n < 2 ? { nextCursor: String(n + 1) } : {}),
    };
  };
  listNonHumanIdentities = async () => ({ items: [] });
  listEntitlements = async () => ({ items: [] });
  listGrants = async () => ({ items: [] });
}

describe.skipIf(!REDIS_URL)("sync worker on real BullMQ", () => {
  let mongod: MongoMemoryServer;
  let client: MongoClient;
  let db: Db;
  let redis: Redis;
  let queues: SyncQueues;
  let worker: Worker<SyncPageJob>;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    client = await MongoClient.connect(mongod.getUri());
    db = client.db("worker_test");
    await ensureIndexes(db);
    redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
  }, 120_000);

  afterAll(async () => {
    await worker?.close();
    await queues?.close();
    await redis?.quit();
    await client?.close();
    await mongod?.stop();
  });

  it("completes a run, waiting out a provider rate limit without failing the page", async () => {
    const connectorId = new ObjectId();
    await db
      .collection<ConnectorDoc>(C.connectors)
      .insertOne({ _id: connectorId, appId: new ObjectId(), type: "synthetic", config: {} });
    const source = new FlakyConnector();

    queues = new SyncQueues(redis);
    const engine = new SyncEngine({
      db,
      enqueue: (job) => queues.enqueue(job),
      loadConnector: async (id) => ({
        doc: (await db.collection<ConnectorDoc>(C.connectors).findOne({ _id: id }))!,
        connector: source,
      }),
    });
    worker = startSyncWorker({ connection: redis, engine, connectorId: connectorId.toHexString() });

    const runId = await engine.startRun(connectorId);
    let run: SyncRun | null = null;
    for (let i = 0; i < 100; i++) {
      run = await db.collection<SyncRun>(C.syncRuns).findOne({ _id: runId });
      if (run?.status !== "running") break;
      await new Promise((r) => setTimeout(r, 100));
    }

    expect(source.rateLimitedOnce).toBe(true);
    expect(run?.status).toBe("succeeded");
    expect(run?.counts.pagesFailed).toBe(0);
    expect(await db.collection(C.accounts).countDocuments()).toBe(3);
  }, 30_000);
});
