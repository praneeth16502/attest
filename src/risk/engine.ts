import { instruments, withSpan } from "../observability.js";
import { ObjectId, type Db } from "mongodb";
import { C, type FindingType, type RiskLevel, type RiskRun } from "../db/collections.js";
import { DEFAULT_RISK_CONFIG, FindingWriter, LIVE, type EntitlementInfo, type RiskConfig } from "./context.js";
import { RULES } from "./rules.js";
import { expireExemptions } from "../review/decisions.js";

export interface RiskEngineOptions {
  now?: Date;
  config?: Partial<RiskConfig>;
  /** Run a subset of rules (default: all). */
  only?: FindingType[];
  log?: (msg: string) => void;
}

/**
 * Runs every rule, upserts findings by fingerprint, then resolves open findings
 * this run no longer sees. Exempted findings keep their status. If any rule
 * fails, nothing is resolved: a crashed rule must not look like fixed access.
 */
export async function runRiskEngine(db: Db, opts: RiskEngineOptions = {}): Promise<RiskRun> {
  const t0 = performance.now();
  return withSpan("risk.run", { "attest.risk.partial": Boolean(opts.only) }, async (span) => {
    const run = await riskRun(db, opts);
    span.setAttributes({ "attest.risk.run_id": run._id.toHexString(), "attest.risk.resolved": run.resolved ?? 0 });
    instruments.riskRunSeconds.record((performance.now() - t0) / 1000, { partial: Boolean(opts.only) });
    return run;
  });
}

async function riskRun(db: Db, opts: RiskEngineOptions): Promise<RiskRun> {
  const now = opts.now ?? new Date();
  const config: RiskConfig = { ...DEFAULT_RISK_CONFIG, ...opts.config };
  const log = opts.log ?? (() => {});
  const runs = db.collection<RiskRun>(C.riskRuns);
  // Expired exemptions reopen their findings before the rules look at them.
  const expired = await expireExemptions(db, now);
  if (expired > 0) log(`${expired} exemptions expired`);
  const run: RiskRun = { _id: new ObjectId(), startedAt: now, status: "running", rules: {} };
  await runs.insertOne(run);

  const entitlements = new Map<string, EntitlementInfo>();
  for await (const e of db.collection(C.entitlements).find(LIVE, { projection: { appId: 1, name: 1, riskLevel: 1, sensitive: 1 } })) {
    entitlements.set((e._id as ObjectId).toHexString(), {
      id: e._id as ObjectId,
      appId: e.appId as ObjectId,
      name: e.name as string,
      riskLevel: (e.riskLevel as RiskLevel | undefined) ?? "low",
      sensitive: Boolean(e.sensitive),
    });
  }
  const appNames = new Map<string, string>();
  for await (const a of db.collection(C.apps).find({}, { projection: { name: 1 } })) {
    appNames.set((a._id as ObjectId).toHexString(), a.name as string);
  }

  try {
    // The rules are independent (each owns its fingerprints), so they run side by side and
    // MongoDB works on several at once. Times are per rule, overlapping.
    const selected = (Object.entries(RULES) as [FindingType, (typeof RULES)[FindingType]][]).filter(([type]) => !opts.only || opts.only.includes(type));
    const outcomes = await Promise.allSettled(
      selected.map(([type, rule]) =>
        withSpan("risk.rule", { "attest.rule": type }, async (span) => {
          const writer = new FindingWriter(db, run._id, now);
          const t0 = performance.now();
          await rule({ db, now, config, entitlements, appNames, emit: (d) => writer.add(d) });
          await writer.flush();
          run.rules[type] = { findings: writer.count, ms: Math.round(performance.now() - t0) };
          span.setAttribute("attest.findings", writer.count);
          instruments.findings.add(writer.count, { rule: type });
          log(`${type}: ${writer.count} findings in ${run.rules[type]!.ms} ms`);
        }),
      ),
    );
    const failed = outcomes.find((o): o is PromiseRejectedResult => o.status === "rejected");
    if (failed) throw failed.reason;

    // Only a full run may resolve: a partial one hasn't looked at every rule.
    const resolved = opts.only
      ? 0
      : (
          await db
            .collection(C.findings)
            .updateMany({ status: "open", lastDetectedRunId: { $ne: run._id } }, { $set: { status: "resolved", resolvedAt: now } })
        ).modifiedCount;

    await runs.updateOne({ _id: run._id }, { $set: { status: "succeeded", finishedAt: new Date(), rules: run.rules, resolved } });
    return { ...run, status: "succeeded", resolved };
  } catch (err) {
    await runs.updateOne({ _id: run._id }, { $set: { status: "failed", finishedAt: new Date(), error: (err as Error).message, rules: run.rules } });
    throw err;
  }
}
