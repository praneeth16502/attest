import type { AnyBulkWriteOperation, Db, Document, ObjectId } from "mongodb";
import { C, type IdentityStatus } from "../db/collections.js";
import type { SourceEntitlement, SourceGrant, SourceNonHumanIdentity, SourceUser } from "../connectors/types.js";
import { sourceHash } from "./hash.js";

/**
 * The normaliser: turns one page of connector output into canonical records.
 *
 * Every write is an upsert on a natural key, so a retried page converges to the
 * same state. Each record carries a `sourceHash`; when it hasn't changed, the
 * record isn't rewritten, only stamped with `lastSeenRunId` so the full-sync
 * sweep knows it still exists (ADR-002).
 */

export interface WriteContext {
  db: Db;
  appId: ObjectId;
  runId: ObjectId;
}

export interface WriteResult {
  written: number;
  unchanged: number;
  /** Grants whose account or entitlement this app doesn't know (yet). */
  unresolved: number;
}

const EMPTY: WriteResult = { written: 0, unchanged: 0, unresolved: 0 };

/** Drops undefined fields: the driver would otherwise store them as null. */
function defined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function sameId(a: ObjectId | undefined, b: ObjectId | undefined): boolean {
  // An unresolved identity never clears an existing link (it may have been set by hand).
  return b === undefined || (a !== undefined && a.equals(b));
}

async function stampUnchanged(ctx: WriteContext, collection: string, ids: ObjectId[]): Promise<void> {
  if (ids.length === 0) return;
  await ctx.db
    .collection(collection)
    .updateMany({ _id: { $in: ids } }, { $set: { lastSeenRunId: ctx.runId }, $unset: { missingSince: "" } });
}

// ---------------------------------------------------------------- accounts

interface AccountRow {
  user: SourceUser;
  identityId: ObjectId | undefined;
}

async function writeAccounts(ctx: WriteContext, rows: AccountRow[]): Promise<WriteResult> {
  if (rows.length === 0) return EMPTY;
  const accounts = ctx.db.collection(C.accounts);
  const existing = new Map<string, Document>();
  const found = accounts.find(
    { appId: ctx.appId, externalId: { $in: rows.map((r) => r.user.externalId) } },
    { projection: { externalId: 1, sourceHash: 1, identityId: 1 } },
  );
  for await (const doc of found) existing.set(doc.externalId as string, doc);

  const ops: AnyBulkWriteOperation[] = [];
  const unchanged: ObjectId[] = [];
  for (const { user, identityId } of rows) {
    const content = {
      username: user.username,
      status: user.status,
      createdAt: user.createdAt,
      lastLoginAt: user.lastLoginAt,
    };
    const hash = sourceHash(content);
    const prev = existing.get(user.externalId);
    if (prev && prev.sourceHash === hash && sameId(prev.identityId as ObjectId | undefined, identityId)) {
      unchanged.push(prev._id as ObjectId);
      continue;
    }
    ops.push({
      updateOne: {
        filter: { appId: ctx.appId, externalId: user.externalId },
        update: {
          $set: defined({ ...content, identityId, sourceHash: hash, lastSeenRunId: ctx.runId }),
          $unset: { missingSince: "" },
        },
        upsert: true,
      },
    });
  }
  if (ops.length > 0) await accounts.bulkWrite(ops, { ordered: false });
  await stampUnchanged(ctx, C.accounts, unchanged);
  return { written: ops.length, unchanged: unchanged.length, unresolved: 0 };
}

/** Humans: resolve (or create) the identity by email, then write the accounts. */
export async function writeUsers(ctx: WriteContext, users: SourceUser[]): Promise<WriteResult> {
  const identities = ctx.db.collection(C.identities);
  const byEmail = new Map<string, SourceUser>();
  for (const u of users) if (u.email) byEmail.set(u.email.toLowerCase(), u);

  const idByEmail = new Map<string, ObjectId>();
  if (byEmail.size > 0) {
    await identities.bulkWrite(
      [...byEmail].map(([email, u]) => ({
        updateOne: {
          filter: { email },
          update: { $setOnInsert: { kind: "human", email, displayName: u.displayName ?? u.username, status: "active" } },
          upsert: true,
        },
      })),
      { ordered: false },
    );
    for await (const doc of identities.find({ email: { $in: [...byEmail.keys()] } }, { projection: { email: 1 } })) {
      idByEmail.set(doc.email as string, doc._id as ObjectId);
    }
  }

  return writeAccounts(
    ctx,
    users.map((user) => ({ user, identityId: user.email ? idByEmail.get(user.email.toLowerCase()) : undefined })),
  );
}

const NHI_STATUS: Record<SourceUser["status"], IdentityStatus> = {
  active: "active",
  suspended: "suspended",
  deleted: "departed",
};

/**
 * Non-human identities: one identity per (app, externalId), linked to its human
 * owner when the source says who that is. Runs after users so owners resolve.
 */
export async function writeNonHumanIdentities(ctx: WriteContext, nhis: SourceNonHumanIdentity[]): Promise<WriteResult> {
  if (nhis.length === 0) return EMPTY;
  const identities = ctx.db.collection(C.identities);

  const ownerByExternalId = new Map<string, ObjectId>();
  const ownerIds = nhis.flatMap((n) => (n.ownerExternalId ? [n.ownerExternalId] : []));
  if (ownerIds.length > 0) {
    const owners = ctx.db
      .collection(C.accounts)
      .find(
        { appId: ctx.appId, externalId: { $in: ownerIds }, identityId: { $exists: true } },
        { projection: { externalId: 1, identityId: 1 } },
      );
    for await (const doc of owners) ownerByExternalId.set(doc.externalId as string, doc.identityId as ObjectId);
  }

  const key = (n: SourceNonHumanIdentity) => `${ctx.appId.toHexString()}:${n.externalId}`;
  await identities.bulkWrite(
    nhis.map((n) => ({
      updateOne: {
        filter: { sourceKey: key(n) },
        update: {
          $set: defined({
            kind: n.kind,
            displayName: n.displayName ?? n.username,
            status: NHI_STATUS[n.status],
            ownerIdentityId: n.ownerExternalId ? ownerByExternalId.get(n.ownerExternalId) : undefined,
          }),
          $setOnInsert: { sourceKey: key(n) },
        },
        upsert: true,
      },
    })),
    { ordered: false },
  );

  const idByKey = new Map<string, ObjectId>();
  for await (const doc of identities.find({ sourceKey: { $in: nhis.map(key) } }, { projection: { sourceKey: 1 } })) {
    idByKey.set(doc.sourceKey as string, doc._id as ObjectId);
  }
  return writeAccounts(
    ctx,
    nhis.map((user) => ({ user, identityId: idByKey.get(key(user)) })),
  );
}

// ------------------------------------------------------------ entitlements

export async function writeEntitlements(ctx: WriteContext, ents: SourceEntitlement[]): Promise<WriteResult> {
  if (ents.length === 0) return EMPTY;
  const coll = ctx.db.collection(C.entitlements);
  const existing = new Map<string, Document>();
  const found = coll.find(
    { appId: ctx.appId, externalId: { $in: ents.map((e) => e.externalId) } },
    { projection: { externalId: 1, sourceHash: 1 } },
  );
  for await (const doc of found) existing.set(doc.externalId as string, doc);

  const ops: AnyBulkWriteOperation[] = [];
  const unchanged: ObjectId[] = [];
  for (const e of ents) {
    const content = { name: e.name, type: e.type, riskLevel: e.riskLevel ?? "low", sensitive: e.sensitive ?? false };
    const hash = sourceHash(content);
    const prev = existing.get(e.externalId);
    if (prev && prev.sourceHash === hash) {
      unchanged.push(prev._id as ObjectId);
      continue;
    }
    ops.push({
      updateOne: {
        filter: { appId: ctx.appId, externalId: e.externalId },
        update: { $set: { ...content, sourceHash: hash, lastSeenRunId: ctx.runId }, $unset: { missingSince: "" } },
        upsert: true,
      },
    });
  }
  if (ops.length > 0) await coll.bulkWrite(ops, { ordered: false });
  await stampUnchanged(ctx, C.entitlements, unchanged);
  return { written: ops.length, unchanged: unchanged.length, unresolved: 0 };
}

// ------------------------------------------------------------------ grants

/**
 * Grants reference accounts and entitlements by external id; both are resolved
 * per page with one `$in` query each. `identityId` and `appId` are copied onto
 * the grant (ADR-001), so a relinked account changes its grants' hash check too.
 */
export async function writeGrants(ctx: WriteContext, grants: SourceGrant[]): Promise<WriteResult> {
  if (grants.length === 0) return EMPTY;
  const accountByExt = new Map<string, Document>();
  const entitlementByExt = new Map<string, ObjectId>();

  const accounts = ctx.db.collection(C.accounts).find(
    { appId: ctx.appId, externalId: { $in: [...new Set(grants.map((g) => g.accountExternalId))] } },
    { projection: { externalId: 1, identityId: 1 } },
  );
  for await (const doc of accounts) accountByExt.set(doc.externalId as string, doc);
  const ents = ctx.db.collection(C.entitlements).find(
    { appId: ctx.appId, externalId: { $in: [...new Set(grants.map((g) => g.entitlementExternalId))] } },
    { projection: { externalId: 1 } },
  );
  for await (const doc of ents) entitlementByExt.set(doc.externalId as string, doc._id as ObjectId);

  interface Resolved {
    accountId: ObjectId;
    entitlementId: ObjectId;
    identityId: ObjectId | undefined;
    grant: SourceGrant;
  }
  const rows = new Map<string, Resolved>(); // dedupes repeats within a page
  let unresolved = 0;
  for (const grant of grants) {
    const account = accountByExt.get(grant.accountExternalId);
    const entitlementId = entitlementByExt.get(grant.entitlementExternalId);
    if (!account || !entitlementId) {
      unresolved++;
      continue;
    }
    const accountId = account._id as ObjectId;
    rows.set(`${accountId.toHexString()}:${entitlementId.toHexString()}`, {
      accountId,
      entitlementId,
      identityId: account.identityId as ObjectId | undefined,
      grant,
    });
  }
  if (rows.size === 0) return { ...EMPTY, unresolved };

  const coll = ctx.db.collection(C.grants);
  const existing = new Map<string, Document>();
  const values = [...rows.values()];
  const found = coll.find(
    {
      accountId: { $in: [...new Set(values.map((r) => r.accountId))] },
      entitlementId: { $in: [...new Set(values.map((r) => r.entitlementId))] },
    },
    { projection: { accountId: 1, entitlementId: 1, sourceHash: 1, identityId: 1 } },
  );
  for await (const doc of found) {
    existing.set(`${(doc.accountId as ObjectId).toHexString()}:${(doc.entitlementId as ObjectId).toHexString()}`, doc);
  }

  const ops: AnyBulkWriteOperation[] = [];
  const unchanged: ObjectId[] = [];
  for (const [key, r] of rows) {
    const content = { source: r.grant.source, grantedAt: r.grant.grantedAt, lastUsedAt: r.grant.lastUsedAt };
    const hash = sourceHash(content);
    const prev = existing.get(key);
    if (prev && prev.sourceHash === hash && sameId(prev.identityId as ObjectId | undefined, r.identityId)) {
      unchanged.push(prev._id as ObjectId);
      continue;
    }
    ops.push({
      updateOne: {
        filter: { accountId: r.accountId, entitlementId: r.entitlementId },
        update: {
          $set: defined({
            ...content,
            appId: ctx.appId,
            identityId: r.identityId,
            sourceHash: hash,
            lastSeenRunId: ctx.runId,
          }),
          $unset: { missingSince: "" },
        },
        upsert: true,
      },
    });
  }
  if (ops.length > 0) await coll.bulkWrite(ops, { ordered: false });
  await stampUnchanged(ctx, C.grants, unchanged);
  return { written: ops.length, unchanged: unchanged.length, unresolved };
}

// --------------------------------------------------------------- tombstones

/**
 * After a *fully successful full* sync: anything in this app the run didn't
 * see gets `missingSince`. Never called after partial or incremental runs,
 * which can't tell "deleted" from "not fetched".
 */
export async function sweepTombstones(db: Db, appId: ObjectId, runId: ObjectId, now: Date): Promise<number> {
  let total = 0;
  for (const name of [C.accounts, C.entitlements, C.grants]) {
    const res = await db
      .collection(name)
      .updateMany(
        { appId, lastSeenRunId: { $ne: runId }, missingSince: { $exists: false } },
        { $set: { missingSince: now } },
      );
    total += res.modifiedCount;
  }
  return total;
}
