/**
 * Scores the recommender on 200 labelled review items against the rules baseline.
 *
 *   npm run eval                       # rules baseline only (free)
 *   npm run eval -- --llm              # also the model (needs ANTHROPIC_API_KEY or `ant auth login`)
 *   npm run eval -- --llm --model claude-sonnet-5-5 --effort low
 *
 * With --llm the set runs twice: the second pass shows what the evidence cache saves.
 * Results go to docs/evals/results.json and docs/evals/results.md.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { buildEvalSet } from "../src/ai/evalset.js";
import { evalRecommender, evalRules, type EvalReport } from "../src/ai/evalRunner.js";
import { AnthropicLLM, DEFAULT_MODEL } from "../src/ai/llm.js";
import { MemoryCache, Recommender } from "../src/ai/recommender.js";

const { values } = parseArgs({
  options: {
    llm: { type: "boolean", default: false },
    model: { type: "string", default: DEFAULT_MODEL },
    effort: { type: "string", default: "medium" },
    concurrency: { type: "string", default: "8" },
    out: { type: "string", default: "docs/evals" },
  },
});

const cases = buildEvalSet();
const reports: EvalReport[] = [evalRules(cases)];

if (values.llm) {
  const effort = values.effort as "low" | "medium" | "high";
  const llm = new AnthropicLLM(values.model, effort);
  const cache = new MemoryCache();
  const errors: unknown[] = [];
  const rec = new Recommender(llm, cache, (e) => errors.push(e));
  const name = `${values.model} (${effort})`;
  console.log(`running ${cases.length} items on ${name}…`);
  const cold = await evalRecommender(name, cases, rec, values.model, Number(values.concurrency));
  if (errors.length === cases.length) {
    console.error("every call failed; first error:", errors[0]);
    console.error("Sign in with `ant auth login`, or set ANTHROPIC_API_KEY, and run again.");
    process.exit(1);
  }
  if (errors.length > 0) console.warn(`${errors.length} calls failed and fell back to the rules; first:`, errors[0]);
  reports.push(cold);
  reports.push(await evalRecommender(`${name}, cached re-run`, cases, rec, values.model, Number(values.concurrency)));
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const usd = (x: number | null) => (x === null ? "–" : `$${x.toFixed(2)}`);
const table = [
  "| Recommender | Agreement | False keeps | Needs human | Guardrail overrides | Cost / 1k items | p50 latency |",
  "|---|---|---|---|---|---|---|",
  ...reports.map(
    (r) =>
      `| ${r.name} | ${pct(r.agreement)} | ${r.falseKeeps} (${pct(r.falseKeepRate)}) | ${pct(r.needsHumanRate)} | ${pct(r.guardrailRate)} | ${usd(r.costPer1kItemsUsd)} | ${r.p50Ms} ms |`,
  ),
].join("\n");

const archetypes = Object.keys(reports[0]!.byArchetype);
const byArchetype = [
  `| Archetype | ${reports.map((r) => r.name).join(" | ")} |`,
  `|---|${reports.map(() => "---").join("|")}|`,
  ...archetypes.map((a) => `| ${a} | ${reports.map((r) => pct(r.byArchetype[a]?.agreement ?? 0)).join(" | ")} |`),
].join("\n");

console.log(`\n${table}\n\n${byArchetype}\n`);
for (const r of reports.slice(1)) console.log(r.name, "guardrails:", r.guardrails, "usage:", r.usage, "cost:", usd(r.costUsd));

await mkdir(values.out, { recursive: true });
await writeFile(`${values.out}/results.json`, JSON.stringify({ ranAt: new Date().toISOString(), reports }, null, 2));
await writeFile(`${values.out}/results.md`, `# Eval results\n\n${new Date().toISOString().slice(0, 10)}, ${cases.length} items.\n\n${table}\n\n## By archetype\n\n${byArchetype}\n`);
console.log(`wrote ${values.out}/results.json and results.md`);
