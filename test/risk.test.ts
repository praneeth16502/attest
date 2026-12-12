import { MongoMemoryServer } from "mongodb-memory-server";
import { MongoClient, ObjectId, type Db } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { C, type Finding, type FindingType } from "../src/db/collections.js";
import { ensureIndexes } from "../src/db/indexes.js";
import { runRiskEngine } from "../src/risk/engine.js";
import { seedWorld } from "../src/synthetic/seed.js";
import { FINANCE_APP, SCALES, World } from "../src/synthetic/world.js";

const NOW = new Date("2026-12-12T00:00:00.000Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);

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

beforeEach(async () => {
  db = client.db(`r_${new ObjectId().toHexString()}`);
  await ensureIndexes(db);
});

/** Tiny fixture builder: one app with named entitlements. */
async function fixture() {
  const appId = new ObjectId();
  await db.collection(C.apps).insertOne({ _id: appId, key: "test", name: "Test App", connectorType: "synthetic" });
  const ent = async (key: string, riskLevel = "low", sensitive = false) => {
    const _id = new ObjectId();
    await db.collection(C.entitlements).insertOne({ _id, appId, externalId: key, name: key, type: "role", riskLevel, sensitive, sourceHash: "x" });
    return _id;
  };
  const person = async (extra: Record<string, unknown> = {}) => {
    const _id = new ObjectId();
    await db.collection(C.identities).insertOne({ _id, kind: "human", displayName: `id-${_id}`, status: "active", ...extra });
    return _id;
  };
  let n = 0;
  const account = async (identityId: ObjectId | undefined, extra: Record<string, unknown> = {}) => {
    const _id = new ObjectId();
    await db.collection(C.accounts).insertOne({
      _id,
      appId,
      externalId: `a${n++}`,
      username: `user${n}`,
      status: "active",
      sourceHash: "x",
      lastLoginAt: daysAgo(1),
      ...(identityId ? { identityId } : {}),
      ...extra,
    });
    return _id;
  };
  const grant = async (accountId: ObjectId, entitlementId: ObjectId, extra: Record<string, unknown> = {}) => {
    const acc = await db.collection(C.accounts).findOne({ _id: accountId });
    const _id = new ObjectId();
    await db.collection(C.grants).insertOne({
      _id,
      accountId,
      entitlementId,
      appId,
      source: "direct",
      sourceHash: "x",
      ...(acc?.identityId ? { identityId: acc.identityId } : {}),
      ...extra,
    });
    return _id;
  };
  return { appId, ent, person, account, grant };
}

const open = (type: FindingType) => db.collection<Finding>(C.findings).find({ type, status: "open" }).toArray();
const run = (only?: FindingType[]) => runRiskEngine(db, { now: NOW, ...(only ? { only } : {}) });

describe("risk rules", () => {
  it("dormant access: by last login, and by unused grant on an active account", async () => {
    const f = await fixture();
    const admin = await f.ent("admin", "critical", true);
    const viewer = await f.ent("viewer");
    const stale = await f.account(await f.person(), { lastLoginAt: daysAgo(200) });
    await f.grant(stale, admin);
    await f.grant(stale, viewer, { lastUsedAt: daysAgo(2) }); // used recently: not dormant
    const active = await f.account(await f.person());
    await f.grant(active, viewer, { lastUsedAt: daysAgo(120) });
    await f.grant(active, admin, { lastUsedAt: daysAgo(1) });

    await run(["dormant_access"]);
    const found = await open("dormant_access");
    expect(found).toHaveLength(2);
    const byLogin = found.find((x) => x.evidence.basis === "login")!;
    expect(byLogin.grantIds).toHaveLength(1);
    expect(byLogin.severity).toBe("high"); // critical role, one step down
    expect(byLogin.evidence).toMatchObject({ daysSinceLogin: 200, thresholdDays: 90, dormantEntitlements: ["admin"] });
    expect(found.find((x) => x.evidence.basis === "usage")?.evidence.daysSinceLastUse).toBe(120);
  });

  it("orphaned accounts: departed person, departed NHI owner, unowned NHI", async () => {
    const f = await fixture();
    const role = await f.ent("editor", "medium", true);
    const leaver = await f.person({ status: "departed" });
    await f.grant(await f.account(leaver), role);
    const agent = new ObjectId();
    await db.collection(C.identities).insertOne({ _id: agent, kind: "agent", displayName: "agent", status: "active", ownerIdentityId: leaver });
    await f.grant(await f.account(agent), role);
    const bot = new ObjectId();
    await db.collection(C.identities).insertOne({ _id: bot, kind: "bot", displayName: "bot", status: "active" });
    await f.grant(await f.account(bot), role);
    const fine = await f.person();
    await f.grant(await f.account(fine), role);

    await run(["orphaned_account"]);
    const reasons = (await open("orphaned_account")).map((x) => x.evidence.reason).sort();
    expect(reasons).toEqual(["identity_departed", "no_owner", "owner_departed"]);
  });

  it("peer outlier: a risky grant few same-department peers hold", async () => {
    const f = await fixture();
    const viewer = await f.ent("viewer");
    const lead = await f.ent("finance-lead", "high", true);
    const people = [];
    for (let i = 0; i < 40; i++) {
      const p = await f.person({ department: "Sales" });
      const a = await f.account(p);
      await f.grant(a, viewer);
      people.push(a);
    }
    await f.grant(people[0]!, lead); // 1 of 40 Sales peers = 2.5% < 3%

    await run(["peer_outlier"]);
    const [x, ...rest] = await open("peer_outlier");
    expect(rest).toHaveLength(0);
    expect(x?.evidence).toMatchObject({ peerGroup: "dept:Sales", peersWithAppAccess: 40, peersWithEntitlement: 1, entitlement: "finance-lead" });
    expect(x?.severity).toBe("high");
  });

  it("SoD conflict, shared credential and sensitive external", async () => {
    const f = await fixture();
    const create = await f.ent("vendor-create", "high", true);
    const approve = await f.ent("payment-approve", "high", true);
    await db.collection(C.sodPolicies).insertOne({ name: "vendor vs pay", leftEntitlementIds: [create], rightEntitlementIds: [approve], severity: "critical" });
    const both = await f.account(await f.person());
    await f.grant(both, create);
    await f.grant(both, approve);
    await f.grant(await f.account(await f.person()), create);

    for (const kind of ["agent", "service"]) {
      const id = new ObjectId();
      await db.collection(C.identities).insertOne({ _id: id, kind, displayName: kind, status: "active" });
      await f.grant(await f.account(id, { credentialId: "tok-1" }), create);
    }

    await f.grant(await f.account(await f.person(), { external: true }), approve);

    await run(["sod_conflict", "shared_credential", "sensitive_external"]);
    const sod = await open("sod_conflict");
    expect(sod).toHaveLength(1);
    expect(sod[0]).toMatchObject({ severity: "critical", evidence: { leftHeld: ["vendor-create"], rightHeld: ["payment-approve"] } });
    const shared = await open("shared_credential");
    expect(shared).toHaveLength(1);
    expect(shared[0]?.evidence).toMatchObject({ credentialId: "tok-1", identityCount: 2, accountCount: 2 });
    expect(shared[0]?.severity).toBe("critical"); // credential reaches a sensitive entitlement
    expect(await open("sensitive_external")).toHaveLength(1);
  });

  it("keeps a finding's identity across runs, resolves it when fixed, and leaves exemptions alone", async () => {
    const f = await fixture();
    const role = await f.ent("editor", "medium", true);
    const leaverA = await f.person({ status: "departed" });
    const leaverB = await f.person({ status: "departed" });
    const accA = await f.account(leaverA);
    const accB = await f.account(leaverB);
    await f.grant(accA, role);
    await f.grant(accB, role);

    await run();
    const first = await db.collection<Finding>(C.findings).find({ type: "orphaned_account" }).toArray();
    expect(first).toHaveLength(2);
    const exempted = first.find((x) => x.accountIds[0]!.equals(accB))!;
    await db.collection(C.findings).updateOne({ _id: exempted._id }, { $set: { status: "exempted" } });

    // A is deprovisioned; B is still there but exempted.
    await db.collection(C.accounts).updateOne({ _id: accA }, { $set: { status: "deleted" } });
    const second = await run();
    expect(second.resolved).toBe(1);
    const after = await db.collection<Finding>(C.findings).find({ type: "orphaned_account" }).toArray();
    expect(after.find((x) => x.accountIds[0]!.equals(accA))?.status).toBe("resolved");
    const b = after.find((x) => x.accountIds[0]!.equals(accB))!;
    expect(b.status).toBe("exempted");
    expect(b._id).toEqual(exempted._id);
    expect(b.detectedAt).toEqual(exempted.detectedAt);

    // A comes back: the same finding reopens.
    await db.collection(C.accounts).updateOne({ _id: accA }, { $set: { status: "active" } });
    await run();
    const reopened = await db.collection<Finding>(C.findings).findOne({ accountIds: accA });
    expect(reopened?.status).toBe("open");
    expect(reopened?.resolvedAt).toBeUndefined();
  });
});

describe("synthetic company end to end", () => {
  it("seeds through the sync engine and every rule finds something", async () => {
    const params = { seed: 42, now: NOW.toISOString(), ...SCALES.tiny };
    const seeded = await seedWorld(db, params, { concurrency: 4 });
    expect(seeded.runs.every((r) => r.status === "succeeded")).toBe(true);
    expect(seeded.counts.grants).toBeGreaterThan(500);

    // people link across apps by email: no account of an employee is left without an identity
    expect(await db.collection(C.accounts).countDocuments({ identityId: { $exists: false } })).toBe(0);

    const result = await runRiskEngine(db, { now: NOW });
    expect(result.status).toBe("succeeded");

    // SoD: exactly the people the world gave both sides of the finance policy.
    const world = new World(params);
    let expectedSod = 0;
    for (let i = 0; i < world.humanCount; i++) {
      const keys = world.humanAccount(FINANCE_APP, i)?.grants.map((g) => g.entitlement) ?? [];
      if (keys.includes("vendor-create") && keys.includes("payment-approve")) expectedSod++;
    }
    expect(result.rules.sod_conflict?.findings).toBe(expectedSod);

    // Shared credentials: credentials held by 2+ active NHIs.
    const holders = new Map<string, number>();
    for (let j = 0; j < params.nhis; j++) {
      const n = world.nhi(j);
      if (!n.suspended) holders.set(n.credentialId, (holders.get(n.credentialId) ?? 0) + 1);
    }
    expect(result.rules.shared_credential?.findings).toBe([...holders.values()].filter((c) => c > 1).length);

    // The other rules fire at rates that guarantee hits even in the tiny world.
    for (const type of ["dormant_access", "orphaned_account", "peer_outlier", "sensitive_external"] as const) {
      expect(result.rules[type]?.findings, type).toBeGreaterThan(0);
    }
  }, 120_000);
});
