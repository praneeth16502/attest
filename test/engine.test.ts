import { MongoMemoryServer } from "mongodb-memory-server";
import { MongoClient, ObjectId, type Db } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { C, type Connector as ConnectorDoc, type SyncRun } from "../src/db/collections.js";
import { ensureIndexes } from "../src/db/indexes.js";
import type {
  Connector,
  ListOptions,
  Page,
  SourceEntitlement,
  SourceGrant,
  SourceNonHumanIdentity,
  SourceUser,
} from "../src/connectors/types.js";
import type { SyncPageJob } from "../src/queue/index.js";
import { SyncEngine } from "../src/sync/engine.js";

/** In-memory source app; pages by offset, and can fail chosen resources. */
class StaticConnector implements Connector {
  readonly type = "synthetic" as const;
  readonly capabilities = { incremental: false, lastLogin: true, grantLastUsed: true, nonHumanIdentities: true };
  users: SourceUser[] = [];
  nhis: SourceNonHumanIdentity[] = [];
  entitlements: SourceEntitlement[] = [];
  grants: SourceGrant[] = [];
  failing = new Set<string>();

  constructor(private readonly pageSize = 2) {}

  private page<T>(resource: string, rows: T[], opts: ListOptions): Promise<Page<T>> {
    if (this.failing.has(resource)) return Promise.reject(new Error(`${resource} exploded`));
    const offset = Number(opts.cursor ?? "0");
    const next = offset + this.pageSize;
    return Promise.resolve({
      items: rows.slice(offset, next),
      ...(next < rows.length ? { nextCursor: String(next) } : {}),
    });
  }
  listUsers = (o: ListOptions) => this.page("users", this.users, o);
  listNonHumanIdentities = (o: ListOptions) => this.page("nonHumanIdentities", this.nhis, o);
  listEntitlements = (o: ListOptions) => this.page("entitlements", this.entitlements, o);
  listGrants = (o: ListOptions) => this.page("grants", this.grants, o);
}

const user = (id: string, email?: string): SourceUser => ({
  externalId: id,
  username: id,
  status: "active",
  raw: {},
  ...(email ? { email } : {}),
});

let mongod: MongoMemoryServer;
let client: MongoClient;
let db: Db;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  client = await MongoClient.connect(mongod.getUri());
}, 120_000);

afterAll(async () => {
  await client?.close();
  await mongod?.stop();
});

let source: StaticConnector;
let connectorId: ObjectId;
let appId: ObjectId;
let queue: SyncPageJob[];
let engine: SyncEngine;
let jobLog: string[];

beforeEach(async () => {
  db = client.db(`t_${new ObjectId().toHexString()}`);
  await ensureIndexes(db);
  appId = new ObjectId();
  connectorId = new ObjectId();
  await db.collection<ConnectorDoc>(C.connectors).insertOne({ _id: connectorId, appId, type: "synthetic", config: {} });

  source = new StaticConnector();
  source.users = [user("u1", "Alice@Example.com"), user("u2", "bob@example.com"), user("u3")];
  source.nhis = [{ ...user("bot1"), kind: "agent", ownerExternalId: "u1" }];
  source.entitlements = [
    { externalId: "admin", name: "Admin", type: "role", riskLevel: "critical", sensitive: true, raw: {} },
    { externalId: "read", name: "Read", type: "permission", raw: {} },
  ];
  source.grants = [
    { accountExternalId: "u1", entitlementExternalId: "admin", source: "direct" },
    { accountExternalId: "u2", entitlementExternalId: "read", source: "group" },
    { accountExternalId: "bot1", entitlementExternalId: "admin", source: "direct" },
    { accountExternalId: "ghost", entitlementExternalId: "read", source: "direct" },
  ];

  queue = [];
  jobLog = [];
  engine = new SyncEngine({
    db,
    enqueue: async (job) => void queue.push(job),
    loadConnector: async (id) => ({
      doc: (await db.collection<ConnectorDoc>(C.connectors).findOne({ _id: id }))!,
      connector: source,
    }),
  });
});

/** Stands in for BullMQ: runs queued jobs; a throwing job "exhausts its retries" and goes to pageFailed. */
async function drain(): Promise<void> {
  for (let guard = 0; queue.length > 0; guard++) {
    if (guard > 1000) throw new Error("queue did not drain");
    const job = queue.shift()!;
    jobLog.push(`${job.resourceType}@${job.cursor ?? "0"}`);
    try {
      await engine.processPage(job);
    } catch (err) {
      await engine.pageFailed(job, (err as Error).message);
    }
  }
}

async function sync(): Promise<SyncRun> {
  const runId = await engine.startRun(connectorId);
  await drain();
  return (await db.collection<SyncRun>(C.syncRuns).findOne({ _id: runId }))!;
}

describe("SyncEngine", () => {
  it("syncs all resources in phase order and links identities", async () => {
    const run = await sync();
    expect(run.status).toBe("succeeded");
    expect(run.counts.unresolved).toBe(1); // the "ghost" grant

    // grants never start before users, entitlements and NHIs are done
    const firstGrant = jobLog.findIndex((j) => j.startsWith("grants"));
    const lastOther = jobLog.findLastIndex((j) => !j.startsWith("grants"));
    expect(firstGrant).toBeGreaterThan(lastOther);

    const alice = await db.collection(C.identities).findOne({ email: "alice@example.com" });
    expect(alice?.kind).toBe("human");
    const bot = await db.collection(C.identities).findOne({ kind: "agent" });
    expect(bot?.ownerIdentityId).toEqual(alice?._id); // NHI owner resolved through u1's account

    const u3 = await db.collection(C.accounts).findOne({ externalId: "u3" });
    expect(u3?.identityId).toBeUndefined(); // no email, stays unlinked

    const grants = await db.collection(C.grants).find().toArray();
    expect(grants).toHaveLength(3);
    const aliceAdmin = grants.find((g) => g.identityId?.equals(alice!._id));
    expect(aliceAdmin?.appId).toEqual(appId); // copied for the hot queries (ADR-001)
  });

  it("skips unchanged records on the next sync and rewrites changed ones", async () => {
    await sync();
    source.users[1] = { ...source.users[1]!, status: "suspended" };
    const run = await sync();
    expect(run.status).toBe("succeeded");
    expect(run.counts.written).toBe(1); // only bob's account
    expect(run.counts.unchanged).toBeGreaterThan(0);
    expect((await db.collection(C.accounts).findOne({ externalId: "u2" }))?.status).toBe("suspended");
  });

  it("tombstones what a full sync no longer sees, and revives it when it returns", async () => {
    await sync();
    const removed = source.grants.shift()!; // u1 loses admin
    let run = await sync();
    expect(run.tombstoned).toBe(1);
    const gone = await db.collection(C.grants).findOne({ missingSince: { $exists: true } });
    expect(gone).not.toBeNull();

    source.grants.unshift(removed);
    run = await sync();
    expect(run.tombstoned).toBe(0);
    expect(await db.collection(C.grants).countDocuments({ missingSince: { $exists: true } })).toBe(0);
  });

  it("is idempotent when a page job runs twice (BullMQ retry after a crash)", async () => {
    const runId = await engine.startRun(connectorId);
    // duplicate every job as it's enqueued
    const original = queue.splice(0);
    queue.push(...original.flatMap((j) => [j, j]));
    const enqueue = queue.push.bind(queue);
    queue.push = (...jobs: SyncPageJob[]) => enqueue(...jobs.flatMap((j) => [j, j]));
    await drain();

    const run = await db.collection<SyncRun>(C.syncRuns).findOne({ _id: runId });
    expect(run?.status).toBe("succeeded");
    expect(await db.collection(C.accounts).countDocuments()).toBe(4);
    expect(await db.collection(C.grants).countDocuments()).toBe(3);
    expect(await db.collection(C.identities).countDocuments()).toBe(3);
  });

  it("links one person across apps by email, with HR attributes from the authoritative source", async () => {
    // App 1 plays Google Workspace: authoritative for people.
    source.users = [
      { ...user("g-alice", "alice@example.com"), person: { department: "Finance", managerEmail: "boss@example.com", status: "active" } },
    ];
    source.nhis = [];
    source.grants = [];
    await sync();

    // App 2 plays Slack: same person, different id and case, no HR attributes.
    const slackApp = new ObjectId();
    const slackConnector = new ObjectId();
    await db.collection<ConnectorDoc>(C.connectors).insertOne({ _id: slackConnector, appId: slackApp, type: "slack", config: {} });
    source = new StaticConnector();
    source.users = [user("S-ALICE", "ALICE@example.com")];
    const runId = await engine.startRun(slackConnector);
    await drain();
    expect((await db.collection<SyncRun>(C.syncRuns).findOne({ _id: runId }))?.status).toBe("succeeded");

    const people = await db.collection(C.identities).find({ kind: "human" }).toArray();
    const alice = people.find((p) => p.email === "alice@example.com");
    const boss = people.find((p) => p.email === "boss@example.com");
    expect(people).toHaveLength(2); // alice + her manager (a placeholder until Workspace syncs them)
    expect(alice).toMatchObject({ department: "Finance", status: "active" });
    expect(alice?.managerId).toEqual(boss?._id);

    const accounts = await db.collection(C.accounts).find({ identityId: alice!._id }).toArray();
    expect(accounts.map((a) => a.externalId).sort()).toEqual(["S-ALICE", "g-alice"]);
  });

  it("marks the run partial on a failed resource and does not tombstone", async () => {
    await sync();
    source.grants = []; // would tombstone every grant if the sweep ran...
    source.failing.add("entitlements"); // ...but the run is incomplete
    const run = await sync();
    expect(run.status).toBe("partial");
    expect(run.resources.entitlements.state).toBe("failed");
    expect(run.resources.entitlements.error).toMatch(/exploded/);
    expect(run.tombstoned).toBe(0);
    expect(await db.collection(C.grants).countDocuments({ missingSince: { $exists: true } })).toBe(0);
  });
});
