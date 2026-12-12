import type { Db } from "mongodb";
import { C, type FindingType, type IdentityKind, type ReviewItem, type RiskLevel, type Severity } from "../db/collections.js";
import { daysBetween } from "../risk/context.js";
import type { ItemFinding } from "../review/scoring.js";
import { sourceHash, stableStringify } from "../sync/hash.js";

export type EvidenceValue = string | number | boolean | null | string[];

/**
 * Everything the recommender sees about one review item. It holds no names of
 * people: the decision doesn't need them, and leaving them out means items
 * that look alike hash alike, so one answer can serve them all.
 *
 * `evidence` is flat: `<findingType>.<key>` for finding evidence, and
 * `subject.*`, `account.*`, `grant.*` for context. Only these keys can be cited.
 */
export interface EvidencePacket {
  access: { app: string; entitlement: string; entitlementRisk: RiskLevel; sensitive: boolean };
  subjectKind: IdentityKind | "unlinked";
  findings: { type: FindingType; severity: Severity }[];
  evidence: Record<string, EvidenceValue>;
}

/** Context about the person and the access that isn't a finding. */
export interface PacketContext {
  subjectStatus?: string;
  external?: boolean;
  daysSinceLogin?: number | null;
  daysSinceLastUse?: number | null;
}

/** Finding evidence fields that only identify people or repeat the access; dropped from the packet. */
const DROP = new Set(["identities", "identityName", "ownerName", "account", "lastLoginAt", "lastUsedAt", "app"]);

const asValue = (v: unknown): EvidenceValue | undefined => {
  if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v as string[];
  return undefined;
};

export function makePacket(
  access: EvidencePacket["access"],
  subjectKind: EvidencePacket["subjectKind"],
  findings: ItemFinding[],
  ctx: PacketContext,
): EvidencePacket {
  const evidence: Record<string, EvidenceValue> = {
    "subject.kind": subjectKind,
    "access.entitlementRisk": access.entitlementRisk,
    "access.sensitive": access.sensitive,
  };
  if (ctx.subjectStatus !== undefined) evidence["subject.status"] = ctx.subjectStatus;
  if (ctx.external !== undefined) evidence["subject.external"] = ctx.external;
  if (ctx.daysSinceLogin !== undefined) evidence["account.daysSinceLogin"] = ctx.daysSinceLogin;
  if (ctx.daysSinceLastUse !== undefined) evidence["grant.daysSinceLastUse"] = ctx.daysSinceLastUse;

  const sorted = [...findings].sort((a, b) => a.type.localeCompare(b.type));
  for (const f of sorted) {
    evidence[`${f.type}.severity`] = f.severity;
    for (const [k, v] of Object.entries(f.evidence)) {
      if (DROP.has(k)) continue;
      const value = asValue(v);
      if (value !== undefined) evidence[`${f.type}.${k}`] = value;
    }
  }
  return { access, subjectKind, findings: sorted.map((f) => ({ type: f.type, severity: f.severity })), evidence };
}

/** Identical packets get identical answers: this is the cache key (with the model and prompt version). */
export const packetHash = (p: EvidencePacket, salt: string) => sourceHash({ salt, packet: JSON.parse(stableStringify(p)) as unknown });

/** Builds the packet for a stored review item. */
export async function packetForItem(db: Db, item: ReviewItem, now: Date): Promise<{ packet: EvidencePacket; findings: ItemFinding[] }> {
  const [findings, subject, account, grant] = await Promise.all([
    db
      .collection(C.findings)
      .find({ _id: { $in: item.findingIds }, status: { $in: ["open", "exempted"] } }, { projection: { type: 1, severity: 1, evidence: 1 } })
      .toArray(),
    item.identityId ? db.collection(C.identities).findOne({ _id: item.identityId }, { projection: { kind: 1, status: 1 } }) : null,
    db.collection(C.accounts).findOne({ _id: item.accountId }, { projection: { lastLoginAt: 1, external: 1 } }),
    db.collection(C.grants).findOne({ _id: item.grantId }, { projection: { lastUsedAt: 1 } }),
  ]);
  const itemFindings: ItemFinding[] = findings.map((f) => ({
    type: f.type as FindingType,
    severity: f.severity as Severity,
    evidence: f.evidence as Record<string, unknown>,
  }));
  const days = (d: unknown) => (d instanceof Date ? daysBetween(now, d) : null);
  const packet = makePacket(
    {
      app: item.display.appName,
      entitlement: item.display.entitlementName,
      entitlementRisk: item.display.entitlementRisk,
      sensitive: item.display.sensitive,
    },
    (subject?.kind as IdentityKind | undefined) ?? "unlinked",
    itemFindings,
    {
      ...(subject ? { subjectStatus: subject.status as string } : {}),
      external: Boolean(account?.external),
      daysSinceLogin: days(account?.lastLoginAt),
      daysSinceLastUse: days(grant?.lastUsedAt),
    },
  );
  return { packet, findings: itemFindings };
}

