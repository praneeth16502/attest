import type { AnyBulkWriteOperation, Db, FindCursor, ObjectId, WithId, Document } from "mongodb";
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

/** Buffers finding upserts and writes them in bulk. */
export class FindingWriter {
  private ops: AnyBulkWriteOperation[] = [];
  count = 0;

  constructor(
    private readonly db: Db,
    private readonly runId: ObjectId,
    private readonly now: Date,
    private readonly batchSize = 1_000,
  ) {}

  async add(d: FindingDraft): Promise<void> {
    const lit = (v: unknown) => ({ $literal: v });
    this.ops.push({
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
    });
    this.count++;
    if (this.ops.length >= this.batchSize) await this.flush();
  }

  async flush(): Promise<void> {
    if (this.ops.length === 0) return;
    const ops = this.ops;
    this.ops = [];
    await this.db.collection(C.findings).bulkWrite(ops, { ordered: false });
  }
}
