import { ObjectId, type Db } from "mongodb";
import { ConnectorRegistry } from "../connectors/registry.js";
import { C, type App, type Connector as ConnectorDoc, type SodPolicy, type SyncRun } from "../db/collections.js";
import { ensureIndexes } from "../db/indexes.js";
import { SyncEngine } from "../sync/engine.js";
import { InProcessQueue } from "../sync/inProcess.js";
import { DIRECTORY_APP, FINANCE_APP, World, type WorldParams } from "./world.js";

export interface SeedResult {
  seconds: number;
  runs: { app: string; status: SyncRun["status"] }[];
  counts: Record<string, number>;
}

/**
 * Seeds a synthetic company through the real sync path: one synthetic
 * connector per app, synced by the same engine and normaliser as GitHub or
 * Slack. The directory syncs first, because it's authoritative for people.
 */
export async function seedWorld(
  db: Db,
  params: WorldParams,
  opts: { concurrency?: number; log?: (msg: string) => void } = {},
): Promise<SeedResult> {
  const log = opts.log ?? (() => {});
  const started = Date.now();
  const world = new World(params);
  await ensureIndexes(db);

  const connectorIds: ObjectId[] = [];
  for (let app = 0; app < params.apps; app++) {
    const key = `synthetic:${params.seed}:${app}`;
    const appDoc = await db.collection<App>(C.apps).findOneAndUpdate(
      { key },
      { $setOnInsert: { _id: new ObjectId(), key, connectorType: "synthetic" }, $set: { name: world.appName(app) } },
      { upsert: true, returnDocument: "after" },
    );
    const conn = await db.collection<ConnectorDoc>(C.connectors).findOneAndUpdate(
      { appId: appDoc!._id },
      {
        $setOnInsert: { _id: new ObjectId(), appId: appDoc!._id, type: "synthetic" },
        $set: { config: { world: JSON.stringify(params), app: String(app) } },
      },
      { upsert: true, returnDocument: "after" },
    );
    connectorIds.push(conn!._id);
  }

  const queue = new InProcessQueue(opts.concurrency ?? 8);
  const registry = new ConnectorRegistry(db);
  const engine = new SyncEngine({ db, enqueue: queue.enqueue, loadConnector: (id) => registry.load(id) });

  log(`syncing directory (${params.people} people)`);
  const runIds = [await engine.startRun(connectorIds[DIRECTORY_APP]!)];
  await queue.drain(engine);

  await setAppOwners(db, world, params);

  log(`syncing ${params.apps - 1} apps`);
  for (const id of connectorIds.slice(1)) runIds.push(await engine.startRun(id));
  await queue.drain(engine);

  await seedSodPolicies(db, params);

  const runs = await db.collection<SyncRun>(C.syncRuns).find({ _id: { $in: runIds } }).toArray();
  const counts: Record<string, number> = {};
  for (const name of [C.identities, C.accounts, C.entitlements, C.grants]) {
    counts[name] = await db.collection(name).estimatedDocumentCount();
  }
  return {
    seconds: (Date.now() - started) / 1000,
    runs: runs.map((r) => ({ app: r.appId.toHexString(), status: r.status })),
    counts,
  };
}

/** App owners come from the directory, so this runs once people exist. */
async function setAppOwners(db: Db, world: World, params: WorldParams): Promise<void> {
  for (let app = 0; app < params.apps; app++) {
    const owner = world.appOwnerIndex(app);
    if (owner === undefined) continue;
    const identity = await db.collection(C.identities).findOne({ email: world.person(owner).email }, { projection: { _id: 1 } });
    if (identity) {
      await db.collection<App>(C.apps).updateOne({ key: `synthetic:${params.seed}:${app}` }, { $set: { ownerIdentityId: identity._id } });
    }
  }
}

/** The finance app's segregation-of-duties rule: whoever creates vendors must not approve payments. */
async function seedSodPolicies(db: Db, params: WorldParams): Promise<void> {
  const finance = await db.collection<App>(C.apps).findOne({ key: `synthetic:${params.seed}:${FINANCE_APP}` });
  if (!finance) return;
  const ents = await db
    .collection(C.entitlements)
    .find({ appId: finance._id, externalId: { $in: ["vendor-create", "payment-approve"] } })
    .toArray();
  const id = (k: string) => ents.find((e) => e.externalId === k)?._id as ObjectId | undefined;
  const left = id("vendor-create");
  const right = id("payment-approve");
  if (!left || !right) return;
  await db.collection<SodPolicy>(C.sodPolicies).updateOne(
    { name: "Vendor creation vs payment approval" },
    {
      $setOnInsert: { _id: new ObjectId() },
      $set: { leftEntitlementIds: [left], rightEntitlementIds: [right], severity: "critical" },
    },
    { upsert: true },
  );
}
