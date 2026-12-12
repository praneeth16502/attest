/**
 * The scale benchmark: times the three hot paths (risk run, campaign
 * generation, the reviewer-facing API) against an already-seeded database, and
 * writes docs/results/bench-<label>.json.
 *
 *   MONGO_URL=mongodb://127.0.0.1:27018 MONGO_DB=attest_full npm run bench -- --label before
 *
 * Seed first (once; about 37 minutes at full scale on a 12-core laptop):
 *   MONGO_URL=... MONGO_DB=attest_full npm run seed -- --scale full --now 2026-12-12
 *
 * It replaces findings, campaigns and review items in that database. Latency
 * is measured client-side over real HTTP, after a warm-up, at fixed concurrency.
 */
import { execSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { parseArgs } from "node:util";
import type { Db, ObjectId } from "mongodb";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { C } from "../src/db/collections.js";
import { ensureIndexes } from "../src/db/indexes.js";
import { connectMongo } from "../src/db/mongo.js";
import { runRiskEngine } from "../src/risk/engine.js";
import { createCampaign } from "../src/review/campaigns.js";

const { values } = parseArgs({
  options: {
    label: { type: "string", default: "run" },
    runs: { type: "string", default: "3" },
    now: { type: "string", default: "2026-12-12" },
    only: { type: "string" },
    concurrency: { type: "string", default: "8" },
  },
});
const RUNS = Number(values.runs);
const NOW = new Date(values.now!);
const CONCURRENCY = Number(values.concurrency);
const only = values.only ? new Set(values.only.split(",")) : undefined;
const want = (p: string) => !only || only.has(p);

// ------------------------------------------------------------------ utils
const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? 0;
};
const summary = (xs: number[]) => ({
  n: xs.length,
  p50: +quantile(xs, 0.5).toFixed(1),
  p95: +quantile(xs, 0.95).toFixed(1),
  p99: +quantile(xs, 0.99).toFixed(1),
  max: +Math.max(...xs).toFixed(1),
});

/** Peak RSS of this process while fn runs. */
async function withPeakRss<T>(fn: () => Promise<T>): Promise<{ result: T; peakRssMb: number }> {
  let peak = process.memoryUsage().rss;
  const t = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 100);
  try {
    const result = await fn();
    return { result, peakRssMb: Math.round(Math.max(peak, process.memoryUsage().rss) / 1e6) };
  } finally {
    clearInterval(t);
  }
}

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) await fn(items[i++]!);
  }));
}

// ------------------------------------------------------------------ paths
async function benchRisk(db: Db) {
  const runs = [];
  for (let r = 0; r < RUNS; r++) {
    if (r === 0) {
      // First run from scratch; later runs are re-runs over existing findings, as nightly runs would be.
      await db.collection(C.findings).deleteMany({});
      await db.collection(C.riskRuns).deleteMany({});
    }
    const t0 = performance.now();
    const { result, peakRssMb } = await withPeakRss(() => runRiskEngine(db, { now: NOW }));
    const ms = Math.round(performance.now() - t0);
    const findings = Object.values(result.rules).reduce((a, x) => a + x.findings, 0);
    runs.push({ kind: r === 0 ? "first" : "rerun", ms, findings, peakRssMb, rules: result.rules });
    console.log(`risk ${r === 0 ? "first" : "rerun"}: ${ms} ms, ${findings} findings, ${peakRssMb} MB`);
  }
  return runs;
}

async function clearCampaigns(db: Db) {
  for (const c of [C.campaigns, C.reviewItems, C.decisions, C.remediationTasks, C.exemptions]) await db.collection(c).deleteMany({});
}

async function benchCampaign(db: Db) {
  await clearCampaigns(db);
  const runs = [];
  for (let r = 0; r < RUNS; r++) {
    if (r > 0) await clearCampaigns(db);
    const t0 = performance.now();
    const { result, peakRssMb } = await withPeakRss(() =>
      createCampaign(db, { name: `Bench ${r + 1}`, scope: {}, dueAt: new Date(NOW.getTime() + 21 * 864e5) }, { now: NOW }),
    );
    const ms = Math.round(performance.now() - t0);
    runs.push({ ms, items: result.counts!.items, attention: result.counts!.attention, peakRssMb });
    console.log(`campaign: ${ms} ms, ${result.counts!.items} items, ${peakRssMb} MB`);
  }
  return runs;
}

async function benchApi(db: Db) {
  const campaign = await db.collection(C.campaigns).findOne({}, { sort: { createdAt: -1 } });
  if (!campaign) throw new Error("no campaign: run the campaign path first");
  const cid = (campaign._id as ObjectId).toHexString();

  const app = buildApp({ logLevel: "warn", db, now: () => NOW });
  const url = await app.listen({ port: 0, host: "127.0.0.1" });
  const get = async (path: string, as?: string) => {
    const t0 = performance.now();
    const res = await fetch(`${url}/api${path}`, as ? { headers: { "x-attest-user": as } } : {});
    const body = (await res.json()) as Record<string, unknown>;
    if (!res.ok) throw new Error(`${path}: ${res.status} ${JSON.stringify(body)}`);
    return { ms: performance.now() - t0, body };
  };

  // Reviewers: the 50 busiest plus 150 others, chosen deterministically.
  const byLoad = await db
    .collection(C.reviewItems)
    .aggregate<{ _id: ObjectId; n: number }>([
      { $match: { campaignId: campaign._id, reviewerId: { $exists: true } } },
      { $group: { _id: "$reviewerId", n: { $sum: 1 } } },
      { $sort: { n: -1, _id: 1 } },
    ])
    .toArray();
  const step = Math.max(1, Math.floor((byLoad.length - 50) / 150));
  const reviewers = [...byLoad.slice(0, 50), ...byLoad.slice(50).filter((_, i) => i % step === 0).slice(0, 150)].map((r) => r._id.toHexString());
  const itemIds = (
    await db.collection(C.reviewItems).find({ campaignId: campaign._id }, { projection: { _id: 1 } }).limit(500_000).toArray()
  )
    .filter((_, i) => i % 1000 === 0)
    .map((x) => (x._id as ObjectId).toHexString());

  const samples: Record<string, number[]> = { queueFirstPage: [], queueDeepPage: [], itemDetail: [], reviewersList: [], campaignMetrics: [] };
  const run = async (name: string, jobs: (() => Promise<number>)[]) => {
    await pool(jobs.slice(0, Math.min(20, jobs.length)), CONCURRENCY, async (j) => void (await j())); // warm-up
    await pool(jobs, CONCURRENCY, async (j) => void samples[name]!.push(await j()));
    console.log(`${name}:`, summary(samples[name]!));
  };

  const firstPage = (r: string) => async () => (await get(`/campaigns/${cid}/queue?limit=50`, r)).ms;
  await run("queueFirstPage", Array.from({ length: 5 }, () => reviewers.map(firstPage)).flat());

  // Deep pages: walk the 20 busiest queues 10 pages in, timing pages 2-10.
  const deep: number[] = [];
  await pool(reviewers.slice(0, 20), CONCURRENCY, async (r) => {
    let after: string | undefined;
    for (let p = 0; p < 10; p++) {
      const { ms, body } = await get(`/campaigns/${cid}/queue?limit=50${after ? `&after=${encodeURIComponent(after)}` : ""}`, r);
      if (p > 0) deep.push(ms);
      after = body.next as string | undefined;
      if (!after) break;
    }
  });
  samples.queueDeepPage = deep;
  console.log("queueDeepPage:", summary(deep));

  await run("itemDetail", itemIds.map((id) => async () => (await get(`/review-items/${id}`)).ms));
  await run("reviewersList", Array.from({ length: 30 }, () => async () => (await get(`/campaigns/${cid}/reviewers`)).ms));
  await run("campaignMetrics", Array.from({ length: 30 }, () => async () => (await get(`/campaigns/${cid}/metrics`)).ms));

  await app.close();
  return Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, summary(v)]));
}

// ------------------------------------------------------------------ main
const config = loadConfig();
const { client, db } = await connectMongo(config.MONGO_URL, config.MONGO_DB);
try {
  await ensureIndexes(db);
  const grants = await db.collection(C.grants).estimatedDocumentCount();
  const accounts = await db.collection(C.accounts).estimatedDocumentCount();
  if (grants < 1_000) throw new Error(`only ${grants} grants in ${config.MONGO_DB}: seed it first`);
  const build = await db.admin().command({ buildInfo: 1 });
  console.log(`benchmarking ${grants.toLocaleString()} grants in ${config.MONGO_DB} (MongoDB ${build.version})`);

  const result = {
    label: values.label,
    measuredAt: new Date().toISOString(),
    commit: execSync("git rev-parse --short HEAD").toString().trim(),
    machine: { cpus: cpus().length, cpu: cpus()[0]?.model, memGb: Math.round(totalmem() / 1e9), node: process.version, mongo: build.version },
    data: { grants, accounts },
    concurrency: CONCURRENCY,
    risk: want("risk") ? await benchRisk(db) : undefined,
    campaign: want("campaign") ? await benchCampaign(db) : undefined,
    api: want("api") ? await benchApi(db) : undefined,
  };
  mkdirSync("docs/results", { recursive: true });
  const out = `docs/results/bench-${values.label}.json`;
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`wrote ${out}`);
} finally {
  await client.close();
}
