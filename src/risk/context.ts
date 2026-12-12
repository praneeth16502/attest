import { createHash } from "node:crypto";
import { MongoBulkWriteError, type AnyBulkWriteOperation, type Db, type FindCursor, type ObjectId, type WithId, type Document } from "mongodb";
import { C, type FindingType, type RiskLevel, type Severity } from "../db/collections.js";

export interface RiskConfig {
  /** Access unused (or not logged into) for longer than this is dormant. */
  dormantDays: number;
  /** A grant held by fewer than this share of peers (same app, same group) is an outlier. */
  peerShareThreshold: number;
  /** Peer groups smaller than this are too small to compare against. */
  minPeers: number;
}

export const DEFAULT_RISK_CONFIG: RiskConfig = { dormantDays: 90, peerShareThreshold: 0.03, minPeers: 10 };

export interface EntitlementInfo {
  id: ObjectId;
  appId: ObjectId;
  name: string;
  riskLevel: RiskLevel;
  sensitive: boolean;
}

/** What a rule emits. The engine turns it into a stored finding with lifecycle fields. */
export interface FindingDraft {
  type: FindingType;
  fingerprint: string;
  identityId?: ObjectId;
  appId?: ObjectId;
  accountIds: ObjectId[];
  grantIds: ObjectId[];
  severity: Severity;
  /** Flat, keyed, JSON-friendly facts. Recommendations may only cite these keys. */
  evidence: Record<string, unknown>;
}

export interface RuleContext {
  db: Db;
  now: Date;
  config: RiskConfig;
  entitlements: Map<string, EntitlementInfo>;
  appNames: Map<string, string>;
  emit(draft: FindingDraft): Promise<void>;
}

export type Rule = (ctx: RuleContext) => Promise<void>;

/** Records not tombstoned by a full sync. Every rule only looks at live access. */
export const LIVE = { missingSince: { $exists: false } } as const;

const RISK_ORDER: RiskLevel[] = ["low", "medium", "high", "critical"];

export function maxRisk(levels: Iterable<RiskLevel>): RiskLevel {
  let best = 0;
  for (const l of levels) best = Math.max(best, RISK_ORDER.indexOf(l));
  return RISK_ORDER[best]!;
}

/** One step down: e.g. dormant access to a critical role is a high finding, not critical. */
export function lower(level: RiskLevel): Severity {
  return RISK_ORDER[Math.max(0, RISK_ORDER.indexOf(level) - 1)]!;
}

export function daysBetween(later: Date, earlier: Date): number {
  return Math.floor((later.getTime() - earlier.getTime()) / 86_400_000);
}

/** Pulls a cursor in fixed-size batches, for `$in` lookups that stay bounded. */
export async function* batches<T extends Document>(cursor: FindCursor<WithId<T>> | AsyncIterable<T>, size = 1_000): AsyncGenerator<T[]> {
  let batch: T[] = [];
  for await (const doc of cursor as AsyncIterable<T>) {
    batch.push(doc);
    if (batch.length >= size) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length > 0) yield batch;
}

/** Live grants of these accounts, grouped by account. */
export async function grantsByAccount(
  db: Db,
  accountIds: ObjectId[],
): Promise<Map<string, { _id: ObjectId; entitlementId: ObjectId; lastUsedAt?: Date }[]>> {
  const out = new Map<string, { _id: ObjectId; entitlementId: ObjectId; lastUsedAt?: Date }[]>();
  const cursor = db
    .collection(C.grants)
    .find({ accountId: { $in: accountIds }, ...LIVE }, { projection: { accountId: 1, entitlementId: 1, lastUsedAt: 1 } });
  for await (const g of cursor) {
    const key = (g.accountId as ObjectId).toHexString();
    let list = out.get(key);
    if (!list) out.set(key, (list = []));
    list.push({
      _id: g._id as ObjectId,
      entitlementId: g.entitlementId as ObjectId,
      ...(g.lastUsedAt ? { lastUsedAt: g.lastUsedAt as Date } : {}),
    });
  }
  return out;
}

/** What a finding's stored content hashes to; unchanged findings skip the full upsert. */
export function contentHash(d: FindingDraft): string {
  return createHash("sha1")
    .update(JSON.stringify([d.type, d.identityId, d.appId, d.accountIds, d.grantIds, d.severity, d.evidence]))
    .digest("base64url");
}

/**
 * Writes findings in batches, only as much as each one needs:
 * - new fingerprints are inserted;
 * - open or exempted findings whose content hasn't changed only get the run marker bumped;
 * - everything else (changed, or reopening a resolved one) gets the full pipeline upsert,
 *   which keeps `detectedAt` and an `exempted` status from earlier runs.
 * Up to `maxInFlight` batches are written while the rule keeps reading.
 */
export class FindingWriter {
  private pending: FindingDraft[] = [];
  private readonly inFlight = new Set<Promise<void>>();
  private error: unknown;
  count = 0;

  constructor(
    private readonly db: Db,
    private readonly runId: ObjectId,
    private readonly now: Date,
    private readonly batchSize = 1_000,
    private readonly maxInFlight = 2,
  ) {}

  async add(d: FindingDraft): Promise<void> {
    this.pending.push(d);
    this.count++;
    if (this.pending.length >= this.batchSize) await this.launch();
  }

  async flush(): Promise<void> {
    if (this.pending.length > 0) await this.launch();
    await Promise.all(this.inFlight);
    this.throwIfFailed();
  }

  private throwIfFailed() {
    if (this.error) throw this.error;
  }

  private async launch(): Promise<void> {
    const batch = this.pending;
    this.pending = [];
    while (this.inFlight.size >= this.maxInFlight) await Promise.race(this.inFlight);
    this.throwIfFailed();
    const p: Promise<void> = this.write(batch)
      .catch((err: unknown) => {
        this.error ??= err;
      })
      .finally(() => this.inFlight.delete(p));
    this.inFlight.add(p);
  }

  private async write(batch: FindingDraft[]): Promise<void> {
    const findings = this.db.collection(C.findings);
    const existing = new Map<string, { contentHash?: string; status: string }>();
    for await (const f of findings.find(
      { fingerprint: { $in: batch.map((d) => d.fingerprint) } },
      { projection: { _id: 0, fingerprint: 1, contentHash: 1, status: 1 } },
    )) {
      existing.set(f.fingerprint as string, { status: f.status as string, ...(f.contentHash ? { contentHash: f.contentHash as string } : {}) });
    }

    const inserts: Document[] = [];
    const unchanged: string[] = [];
    const upserts: AnyBulkWriteOperation[] = [];
    const inBatch = new Set<string>();
    for (const d of batch) {
      const hash = contentHash(d);
      const e = existing.get(d.fingerprint);
      if (inBatch.has(d.fingerprint)) upserts.push(this.upsert(d, hash));
      else if (!e) inserts.push(this.doc(d, hash));
      else if (e.contentHash === hash && (e.status === "open" || e.status === "exempted")) unchanged.push(d.fingerprint);
      else upserts.push(this.upsert(d, hash));
      inBatch.add(d.fingerprint);
    }

    await Promise.all([
      inserts.length > 0 ? this.insert(inserts) : undefined,
      unchanged.length > 0
        ? findings.updateMany({ fingerprint: { $in: unchanged } }, { $set: { lastDetectedAt: this.now, lastDetectedRunId: this.runId } })
        : undefined,
      upserts.length > 0 ? findings.bulkWrite(upserts, { ordered: false }) : undefined,
    ]);
  }

  /** Inserts new findings; one that appeared meanwhile (a duplicate key) is upserted instead. */
  private async insert(docs: Document[]): Promise<void> {
    try {
      await this.db.collection(C.findings).insertMany(docs, { ordered: false });
    } catch (err) {
      if (!(err instanceof MongoBulkWriteError)) throw err;
      const errors = Array.isArray(err.writeErrors) ? err.writeErrors : [err.writeErrors];
      if (!errors.every((e) => e.code === 11000)) throw err;
      const retry = errors.map((e) => docs[e.index]!);
      await this.db.collection(C.findings).bulkWrite(
        retry.map((doc) => this.upsert(doc as unknown as FindingDraft, doc.contentHash as string)),
        { ordered: false },
      );
    }
  }

  private doc(d: FindingDraft, hash: string): Document {
    return {
      type: d.type,
      fingerprint: d.fingerprint,
      ...(d.identityId ? { identityId: d.identityId } : {}),
      ...(d.appId ? { appId: d.appId } : {}),
      accountIds: d.accountIds,
      grantIds: d.grantIds,
      severity: d.severity,
      evidence: d.evidence,
      lastDetectedAt: this.now,
      lastDetectedRunId: this.runId,
      status: "open",
      detectedAt: this.now,
      contentHash: hash,
    };
  }

  private upsert(d: FindingDraft, hash: string): AnyBulkWriteOperation {
    const lit = (v: unknown) => ({ $literal: v });
    return {
      updateOne: {
        filter: { fingerprint: d.fingerprint },
        // Pipeline update: keeps `detectedAt` and an `exempted` status from earlier runs,
        // and reopens a finding that had been resolved.
        update: [
          {
            $set: {
              type: lit(d.type),
              fingerprint: lit(d.fingerprint),
              identityId: d.identityId ? lit(d.identityId) : "$$REMOVE",
              appId: d.appId ? lit(d.appId) : "$$REMOVE",
              accountIds: lit(d.accountIds),
              grantIds: lit(d.grantIds),
              severity: lit(d.severity),
              evidence: lit(d.evidence),
              contentHash: lit(hash),
              lastDetectedAt: lit(this.now),
              lastDetectedRunId: lit(this.runId),
              status: { $cond: [{ $eq: ["$status", "exempted"] }, "exempted", "open"] },
              detectedAt: { $ifNull: ["$detectedAt", lit(this.now)] },
            },
          },
          { $unset: ["resolvedAt"] },
        ],
        upsert: true,
      },
    };
  }
}
