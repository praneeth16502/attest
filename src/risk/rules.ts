import { ObjectId, type Document } from "mongodb";
import { C, type RiskLevel, type SodPolicy } from "../db/collections.js";
import {
  LIVE,
  batches,
  daysBetween,
  grantsByAccount,
  lower,
  maxRisk,
  type EntitlementInfo,
  type Rule,
  type RuleContext,
} from "./context.js";

/**
 * The six deterministic risk rules. None of them needs an LLM: they produce
 * structured, keyed evidence, which the AI recommender later reads and cites.
 */

const ACTIVE_ACCOUNT = { status: "active", ...LIVE } as const;
const hex = (id: ObjectId) => id.toHexString();
const NAMES_CAP = 10;

function entNames(ctx: RuleContext, ids: ObjectId[]): string[] {
  return ids.slice(0, NAMES_CAP).map((id) => ctx.entitlements.get(hex(id))?.name ?? hex(id));
}

function ents(ctx: RuleContext, ids: ObjectId[]): EntitlementInfo[] {
  return ids.flatMap((id) => {
    const e = ctx.entitlements.get(hex(id));
    return e ? [e] : [];
  });
}

// --------------------------------------------------------------- dormant

/**
 * Dormant access: the account hasn't logged in for N days (all its grants are
 * dormant), or a grant itself hasn't been used for N days while the user is
 * otherwise active. One finding per account.
 */
export const dormantAccess: Rule = async (ctx) => {
  const cutoff = new Date(ctx.now.getTime() - ctx.config.dormantDays * 86_400_000);
  const accounts = ctx.db.collection(C.accounts);
  const seen = new Set<string>();

  const emit = async (account: Document, grants: { _id: ObjectId; entitlementId: ObjectId; lastUsedAt?: Date }[], basis: "login" | "usage") => {
    if (grants.length === 0) return;
    const entIds = grants.map((g) => g.entitlementId);
    const lastUse = grants.reduce<Date | undefined>((m, g) => (g.lastUsedAt && (!m || g.lastUsedAt > m) ? g.lastUsedAt : m), undefined);
    const lastLoginAt = account.lastLoginAt as Date | undefined;
    await ctx.emit({
      type: "dormant_access",
      fingerprint: `dormant_access:${hex(account._id)}`,
      ...(account.identityId ? { identityId: account.identityId } : {}),
      appId: account.appId,
      accountIds: [account._id],
      grantIds: grants.map((g) => g._id),
      severity: lower(maxRisk(ents(ctx, entIds).map((e) => e.riskLevel))),
      evidence: {
        basis,
        app: ctx.appNames.get(hex(account.appId)) ?? hex(account.appId),
        thresholdDays: ctx.config.dormantDays,
        ...(lastLoginAt ? { lastLoginAt: lastLoginAt.toISOString(), daysSinceLogin: daysBetween(ctx.now, lastLoginAt) } : {}),
        ...(lastUse ? { lastUsedAt: lastUse.toISOString(), daysSinceLastUse: daysBetween(ctx.now, lastUse) } : {}),
        dormantGrantCount: grants.length,
        dormantEntitlements: entNames(ctx, entIds),
        sensitiveDormantCount: ents(ctx, entIds).filter((e) => e.sensitive).length,
      },
    });
  };

  // 1) No login for N days: every grant not used recently is dormant.
  const stale = accounts.find(
    { lastLoginAt: { $lt: cutoff }, ...ACTIVE_ACCOUNT },
    { projection: { identityId: 1, appId: 1, lastLoginAt: 1 } },
  );
  for await (const batch of batches(stale)) {
    const byAccount = await grantsByAccount(ctx.db, batch.map((a) => a._id as ObjectId));
    for (const a of batch) {
      seen.add(hex(a._id as ObjectId));
      const grants = (byAccount.get(hex(a._id as ObjectId)) ?? []).filter((g) => !g.lastUsedAt || g.lastUsedAt < cutoff);
      await emit(a, grants, "login");
    }
  }

  // 2) Grants unused for N days on accounts that still log in.
  const unused = ctx.db.collection(C.grants).aggregate<{ _id: ObjectId; grants: { _id: ObjectId; entitlementId: ObjectId; lastUsedAt: Date }[] }>([
    { $match: { lastUsedAt: { $lt: cutoff }, ...LIVE } },
    { $group: { _id: "$accountId", grants: { $push: { _id: "$_id", entitlementId: "$entitlementId", lastUsedAt: "$lastUsedAt" } } } },
  ]);
  for await (const batch of batches(unused)) {
    const fresh = batch.filter((b) => !seen.has(hex(b._id)));
    if (fresh.length === 0) continue;
    const accts = new Map<string, Document>();
    for await (const a of accounts.find(
      { _id: { $in: fresh.map((b) => b._id) }, ...ACTIVE_ACCOUNT },
      { projection: { identityId: 1, appId: 1, lastLoginAt: 1 } },
    )) {
      accts.set(hex(a._id as ObjectId), a);
    }
    for (const b of fresh) {
      const a = accts.get(hex(b._id));
      if (a) await emit(a, b.grants, "usage");
    }
  }
};

// -------------------------------------------------------------- orphaned

/**
 * Orphaned accounts: still active although the person has left or been
 * suspended, or a non-human identity whose owner has left, or that has no owner.
 */
export const orphanedAccount: Rule = async (ctx) => {
  const identities = ctx.db.collection(C.identities);
  const reasons = new Map<string, Record<string, unknown> & { reason: string; sensitiveBoost: boolean }>();

  for await (const p of identities.find(
    { kind: "human", status: { $in: ["departed", "suspended"] } },
    { projection: { status: 1, displayName: 1 } },
  )) {
    reasons.set(hex(p._id as ObjectId), {
      reason: p.status === "departed" ? "identity_departed" : "identity_suspended",
      identityStatus: p.status,
      identityName: p.displayName,
      sensitiveBoost: true,
    });
  }

  const nhis = await identities
    .find({ kind: { $ne: "human" }, status: "active" }, { projection: { kind: 1, displayName: 1, ownerIdentityId: 1 } })
    .toArray();
  const ownerIds = [...new Set(nhis.flatMap((n) => (n.ownerIdentityId ? [hex(n.ownerIdentityId as ObjectId)] : [])))];
  const owners = new Map<string, Document>();
  for (const batch of chunk(ownerIds, 1_000)) {
    for await (const o of identities.find(
      { _id: { $in: batch.map((h) => new ObjectId(h)) } },
      { projection: { status: 1, displayName: 1 } },
    )) {
      owners.set(hex(o._id as ObjectId), o);
    }
  }
  for (const n of nhis) {
    const owner = n.ownerIdentityId ? owners.get(hex(n.ownerIdentityId as ObjectId)) : undefined;
    const base = { identityKind: n.kind, identityName: n.displayName };
    if (!owner) {
      reasons.set(hex(n._id as ObjectId), { ...base, reason: "no_owner", sensitiveBoost: false });
    } else if (owner.status !== "active") {
      reasons.set(hex(n._id as ObjectId), {
        ...base,
        reason: owner.status === "departed" ? "owner_departed" : "owner_suspended",
        ownerName: owner.displayName,
        ownerStatus: owner.status,
        sensitiveBoost: true,
      });
    }
  }

  const ids = [...reasons.keys()];
  for (const batch of chunk(ids, 1_000)) {
    const objectIds = batch.map((h) => new ObjectId(h));
    const accounts = await ctx.db
      .collection(C.accounts)
      .find({ identityId: { $in: objectIds }, ...ACTIVE_ACCOUNT }, { projection: { identityId: 1, appId: 1, username: 1 } })
      .toArray();
    const byAccount = await grantsByAccount(ctx.db, accounts.map((a) => a._id as ObjectId));
    for (const a of accounts) {
      const why = reasons.get(hex(a.identityId as ObjectId))!;
      const grants = byAccount.get(hex(a._id as ObjectId)) ?? [];
      if (grants.length === 0) continue;
      const held = ents(ctx, grants.map((g) => g.entitlementId));
      const sensitive = held.filter((e) => e.sensitive).length;
      const { sensitiveBoost, ...evidence } = why;
      await ctx.emit({
        type: "orphaned_account",
        fingerprint: `orphaned_account:${hex(a._id as ObjectId)}`,
        identityId: a.identityId,
        appId: a.appId,
        accountIds: [a._id],
        grantIds: grants.map((g) => g._id),
        severity: sensitive > 0 ? (sensitiveBoost ? "high" : "medium") : sensitiveBoost ? "medium" : "low",
        evidence: {
          ...evidence,
          app: ctx.appNames.get(hex(a.appId)) ?? hex(a.appId),
          account: a.username,
          grantCount: grants.length,
          sensitiveGrantCount: sensitive,
          entitlements: entNames(ctx, grants.map((g) => g.entitlementId)),
        },
      });
    }
  }
};

// ---------------------------------------------------------- peer outlier

/**
 * Over-privilege vs peers: a grant held by under X% of the identity's peers
 * who use the same app. Peers are the same department for people and the same
 * kind (agent, service, bot) for non-human identities. Low-risk grants are ignored.
 *
 * Profiled at 1.08M grants (docs/benchmark.md): the cost was shipping every
 * grant to Node, twice. Now MongoDB groups server-side (each identity's
 * non-low roles, each identity's apps; both at once), Node counts holders and
 * peers per group from ~50k summaries, and only the outlier grants themselves
 * are fetched.
 */
export const peerOutlier: Rule = async (ctx) => {
  const groupOf = new Map<string, string>();
  for await (const i of ctx.db.collection(C.identities).find({}, { projection: { kind: 1, department: 1 } })) {
    if (i.kind === "human") {
      if (i.department) groupOf.set(hex(i._id as ObjectId), `dept:${i.department}`);
    } else {
      groupOf.set(hex(i._id as ObjectId), `kind:${i.kind}`);
    }
  }

  const nonLow = [...ctx.entitlements.values()].filter((e) => e.riskLevel !== "low").map((e) => e.id);
  const byIdentity = (collection: string, match: Document, field: "entitlementId" | "appId") =>
    ctx.db
      .collection(collection)
      .aggregate<{ _id: ObjectId; ids: ObjectId[] }>([{ $match: match }, { $group: { _id: "$identityId", ids: { $push: "$" + field } } }], { allowDiskUse: true })
      .toArray();
  const [rolesOf, appsOf] = await Promise.all([
    byIdentity(C.grants, { entitlementId: { $in: nonLow }, identityId: { $exists: true }, ...LIVE }, "entitlementId"),
    byIdentity(C.accounts, { identityId: { $exists: true }, ...ACTIVE_ACCOUNT }, "appId"),
  ]);

  // Peers per (app, group): live accounts of the group's identities in the app.
  const peers = new Map<string, number>();
  for (const { _id, ids } of appsOf) {
    const grp = groupOf.get(hex(_id));
    if (!grp) continue;
    for (const app of ids) {
      const key = `${hex(app)}|${grp}`;
      peers.set(key, (peers.get(key) ?? 0) + 1);
    }
  }
  // Holders per (role, group).
  const holders = new Map<string, number>();
  for (const { _id, ids } of rolesOf) {
    const grp = groupOf.get(hex(_id));
    if (!grp) continue;
    for (const ent of ids) {
      const key = `${hex(ent)}|${grp}`;
      holders.set(key, (holders.get(key) ?? 0) + 1);
    }
  }

  // Identities holding a role that few of their peers hold: the only grants worth fetching.
  const isRare = (entHex: string, grp: string) => {
    const e = ctx.entitlements.get(entHex);
    if (!e) return false;
    const peerCount = peers.get(`${hex(e.appId)}|${grp}`) ?? 0;
    return peerCount >= ctx.config.minPeers && (holders.get(`${entHex}|${grp}`) ?? 0) / peerCount < ctx.config.peerShareThreshold;
  };
  const suspects = new Map<string, ObjectId>();
  const suspectRoles = new Map<string, ObjectId>();
  for (const { _id, ids } of rolesOf) {
    const grp = groupOf.get(hex(_id));
    if (!grp) continue;
    for (const ent of ids) {
      if (!isRare(hex(ent), grp)) continue;
      suspects.set(hex(_id), _id);
      suspectRoles.set(hex(ent), ent);
    }
  }

  for (const batch of chunk([...suspects.values()], 1_000)) {
    const grants = await ctx.db
      .collection(C.grants)
      .find(
        { identityId: { $in: batch }, entitlementId: { $in: [...suspectRoles.values()] }, ...LIVE },
        { projection: { identityId: 1, entitlementId: 1, appId: 1, accountId: 1 } },
      )
      .sort({ _id: 1 })
      .toArray();
    for (const g of grants) {
      const grp = groupOf.get(hex(g.identityId as ObjectId));
      const e = ctx.entitlements.get(hex(g.entitlementId as ObjectId));
      if (!grp || !e) continue;
      const peerCount = peers.get(`${hex(g.appId as ObjectId)}|${grp}`) ?? 0;
      if (peerCount < ctx.config.minPeers) continue;
      const holding = holders.get(`${hex(g.entitlementId as ObjectId)}|${grp}`) ?? 0;
      const share = holding / peerCount;
      if (share >= ctx.config.peerShareThreshold) continue;
      await ctx.emit({
        type: "peer_outlier",
        fingerprint: `peer_outlier:${hex(g._id as ObjectId)}`,
        identityId: g.identityId,
        appId: g.appId,
        accountIds: [g.accountId],
        grantIds: [g._id],
        severity: e.riskLevel,
        evidence: {
          app: ctx.appNames.get(hex(g.appId as ObjectId)) ?? hex(g.appId as ObjectId),
          entitlement: e.name,
          entitlementRisk: e.riskLevel,
          sensitive: e.sensitive,
          peerGroup: grp,
          peersWithAppAccess: peerCount,
          peersWithEntitlement: holding,
          peerShare: Math.round(share * 1000) / 1000,
          thresholdShare: ctx.config.peerShareThreshold,
        },
      });
    }
  }
};

// ---------------------------------------------------------------- SoD

/** Segregation of duties: one identity holds both sides of a policy. */
export const sodConflict: Rule = async (ctx) => {
  const grants = ctx.db.collection(C.grants);
  for await (const policy of ctx.db.collection<SodPolicy>(C.sodPolicies).find()) {
    const side = async (ids: ObjectId[]) => {
      const m = new Map<string, Document[]>();
      for await (const g of grants.find(
        { entitlementId: { $in: ids }, identityId: { $exists: true }, ...LIVE },
        { projection: { identityId: 1, entitlementId: 1, accountId: 1, appId: 1 } },
      )) {
        const k = hex(g.identityId as ObjectId);
        let l = m.get(k);
        if (!l) m.set(k, (l = []));
        l.push(g);
      }
      return m;
    };
    const left = await side(policy.leftEntitlementIds);
    const right = await side(policy.rightEntitlementIds);
    for (const [identity, l] of left) {
      const r = right.get(identity);
      if (!r) continue;
      const all = [...l, ...r];
      await ctx.emit({
        type: "sod_conflict",
        fingerprint: `sod_conflict:${hex(policy._id)}:${identity}`,
        identityId: l[0]!.identityId,
        ...(new Set(all.map((g) => hex(g.appId as ObjectId))).size === 1 ? { appId: l[0]!.appId } : {}),
        accountIds: [...new Map(all.map((g) => [hex(g.accountId as ObjectId), g.accountId as ObjectId])).values()],
        grantIds: all.map((g) => g._id as ObjectId),
        severity: policy.severity,
        evidence: {
          policy: policy.name,
          policySeverity: policy.severity,
          leftHeld: entNames(ctx, l.map((g) => g.entitlementId as ObjectId)),
          rightHeld: entNames(ctx, r.map((g) => g.entitlementId as ObjectId)),
        },
      });
    }
  }
};

// ---------------------------------------------------- shared credential

/** One credential (token, key) used by accounts of more than one identity in the same app. */
export const sharedCredential: Rule = async (ctx) => {
  const groups = ctx.db.collection(C.accounts).aggregate<{ _id: { app: ObjectId; cred: string }; accounts: ObjectId[]; identities: ObjectId[] }>([
    { $match: { credentialId: { $exists: true }, ...ACTIVE_ACCOUNT } },
    { $group: { _id: { app: "$appId", cred: "$credentialId" }, accounts: { $push: "$_id" }, identities: { $addToSet: "$identityId" } } },
    { $match: { "identities.1": { $exists: true } } },
  ]);
  for await (const g of groups) {
    const byAccount = await grantsByAccount(ctx.db, g.accounts);
    const grants = [...byAccount.values()].flat();
    const held = ents(ctx, grants.map((x) => x.entitlementId));
    const names = await ctx.db
      .collection(C.identities)
      .find({ _id: { $in: g.identities.slice(0, NAMES_CAP) } }, { projection: { displayName: 1 } })
      .map((i) => i.displayName as string)
      .toArray();
    await ctx.emit({
      type: "shared_credential",
      fingerprint: `shared_credential:${hex(g._id.app)}:${g._id.cred}`,
      appId: g._id.app,
      accountIds: g.accounts,
      grantIds: grants.map((x) => x._id),
      severity: held.some((e) => e.sensitive) ? "critical" : "high",
      evidence: {
        app: ctx.appNames.get(hex(g._id.app)) ?? hex(g._id.app),
        credentialId: g._id.cred,
        accountCount: g.accounts.length,
        identityCount: g.identities.length,
        identities: names,
        entitlements: [...new Set(held.map((e) => e.name))].slice(0, NAMES_CAP),
      },
    });
  }
};

// --------------------------------------------------- sensitive external

/** Sensitive entitlements held by external accounts (guests, outside collaborators, contractors). */
export const sensitiveExternal: Rule = async (ctx) => {
  const external = ctx.db
    .collection(C.accounts)
    .find({ external: true, ...ACTIVE_ACCOUNT }, { projection: { identityId: 1, appId: 1, username: 1 } });
  for await (const batch of batches(external)) {
    const byAccount = await grantsByAccount(ctx.db, batch.map((a) => a._id as ObjectId));
    for (const a of batch) {
      const sensitive = (byAccount.get(hex(a._id as ObjectId)) ?? []).filter((g) => ctx.entitlements.get(hex(g.entitlementId))?.sensitive);
      if (sensitive.length === 0) continue;
      const held = ents(ctx, sensitive.map((g) => g.entitlementId));
      await ctx.emit({
        type: "sensitive_external",
        fingerprint: `sensitive_external:${hex(a._id as ObjectId)}`,
        ...(a.identityId ? { identityId: a.identityId } : {}),
        appId: a.appId,
        accountIds: [a._id],
        grantIds: sensitive.map((g) => g._id),
        severity: maxRisk(held.map((e) => e.riskLevel)) as RiskLevel,
        evidence: {
          app: ctx.appNames.get(hex(a.appId)) ?? hex(a.appId),
          account: a.username,
          external: true,
          sensitiveEntitlements: held.map((e) => e.name).slice(0, NAMES_CAP),
        },
      });
    }
  }
};

export const RULES = {
  dormant_access: dormantAccess,
  orphaned_account: orphanedAccount,
  peer_outlier: peerOutlier,
  sod_conflict: sodConflict,
  shared_credential: sharedCredential,
  sensitive_external: sensitiveExternal,
} as const;

// ---------------------------------------------------------------- utils

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
