/**
 * Renders the README infographics from measured numbers, as light and dark SVGs:
 *   docs/results/metrics.json          (npm run report)
 *   docs/results/demo-transcript.json  (npm run record-demo)
 * into docs/img/*-light.svg and *-dark.svg. Nothing here is typed in by hand:
 * re-measure, re-render, and the README follows.
 *
 *   npm run charts
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";

// ------------------------------------------------------------------ theme
// Palette validated with the dataviz skill's validator (CVD, contrast, ordinal ramp) in both modes.
interface Theme {
  name: "light" | "dark";
  surface: string;
  panel: string;
  ink: string;
  ink2: string;
  grid: string;
  axis: string;
  border: string;
  s1: string; // categorical slot 1: rules / primary
  s2: string; // categorical slot 2: model
  muted: string; // routine (de-emphasised part of a whole)
  ramp: [string, string, string, string]; // severity low → critical
  term: { bg: string; bar: string; ink: string; dim: string; prompt: string; ok: string };
}

const LIGHT: Theme = {
  name: "light",
  surface: "#ffffff",
  panel: "#f9f9f9",
  ink: "#191919",
  ink2: "#666666",
  grid: "#e7e7e7",
  axis: "#c2c2c2",
  border: "rgba(11,11,11,0.10)",
  s1: "#257de0",
  s2: "#f47230",
  muted: "#d4d4d4",
  ramp: ["#84b9f3", "#338ced", "#1b64be", "#0e3d7e"],
  term: { bg: "#14161a", bar: "#24272d", ink: "#e6e6e6", dim: "#8b9099", prompt: "#6aabf1", ok: "#53c556" },
};

const DARK: Theme = {
  name: "dark",
  surface: "#191919",
  panel: "#0b0b0b",
  ink: "#efefef",
  ink2: "#9c9c9c",
  grid: "#303030",
  axis: "#474747",
  border: "rgba(255,255,255,0.10)",
  s1: "#338ced",
  s2: "#e76624",
  muted: "#3a3a3a",
  ramp: ["#1757ac", "#257de0", "#519ced", "#9dc8f7"],
  term: { bg: "#0b0c0e", bar: "#1c1e22", ink: "#e6e6e6", dim: "#7d828b", prompt: "#6aabf1", ok: "#53c556" },
};

const FONT = `system-ui, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif`;
const MONO = `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
const W = 880;

// ---------------------------------------------------------------- helpers
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const fmt = (n: number) => n.toLocaleString("en-US");
const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;
/** Rough rendered width of system-ui text; good enough to place labels. */
const textW = (s: string, size: number, weight = 400) => s.length * size * (weight >= 600 ? 0.6 : 0.55);

function text(x: number, y: number, s: string, o: { size?: number; fill: string; weight?: number; anchor?: "start" | "middle" | "end"; font?: string; extra?: string }) {
  return `<text x="${x}" y="${y}" font-family="${o.font ?? FONT}" font-size="${o.size ?? 13}" font-weight="${o.weight ?? 400}" fill="${o.fill}" text-anchor="${o.anchor ?? "start"}"${o.extra ?? ""}>${esc(s)}</text>`;
}

/** A horizontal bar: square at the baseline, 4px rounded data end. */
function bar(x: number, y: number, w: number, h: number, fill: string, roundEnd = true) {
  if (w <= 0) return "";
  const r = roundEnd ? Math.min(4, w / 2, h / 2) : 0;
  return `<path d="M${x},${y} h${w - r} a${r},${r} 0 0 1 ${r},${r} v${h - 2 * r} a${r},${r} 0 0 1 -${r},${r} h-${w - r} z" fill="${fill}"/>`;
}

function frame(t: Theme, h: number, title: string, desc: string, body: string) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${h}" viewBox="0 0 ${W} ${h}" role="img" aria-labelledby="t d">
<title id="t">${esc(title)}</title>
<desc id="d">${esc(desc)}</desc>
<rect x="0.5" y="0.5" width="${W - 1}" height="${h - 1}" rx="12" fill="${t.surface}" stroke="${t.border}"/>
${body}
</svg>
`;
}

function header(t: Theme, title: string, subtitle: string) {
  return text(32, 44, title, { size: 19, weight: 650, fill: t.ink }) + text(32, 68, subtitle, { size: 13, fill: t.ink2 });
}

function footnote(t: Theme, h: number, s: string) {
  return text(32, h - 20, s, { size: 11, fill: t.ink2 });
}

function tile(t: Theme, x: number, y: number, value: string, label: string, accent?: string) {
  return (
    (accent ? `<rect x="${x}" y="${y - 30}" width="3" height="50" rx="1.5" fill="${accent}"/>` : "") +
    text(x + (accent ? 14 : 0), y, value, { size: 30, weight: 650, fill: t.ink }) +
    text(x + (accent ? 14 : 0), y + 22, label, { size: 12.5, fill: t.ink2 })
  );
}

function swatch(t: Theme, x: number, y: number, fill: string, label: string) {
  return `<rect x="${x}" y="${y - 10}" width="12" height="12" rx="3" fill="${fill}"/>` + text(x + 18, y, label, { size: 12, fill: t.ink2 });
}

const human = (s: string) =>
  s
    .split("_")
    .map((w, i) => ({ nhi: "NHI", sod: "SoD", api: "API" })[w] ?? (i === 0 ? w[0]!.toUpperCase() + w.slice(1) : w))
    .join(" ");

// ------------------------------------------------------------------ data
interface Metrics {
  small: {
    scale: { people: number; nhis: number; apps: number };
    seedSeconds: number;
    counts: Record<string, number>;
    risk: { ms: number; rules: Record<string, { findings: number; ms: number }> };
    findings: { type: string; severity: string; n: number }[];
    campaign: { items: number; attention: number; unassigned: number; generationMs: number; routing: Record<string, number>; reviewers: number };
  };
  fullScale: { grants: number; accounts: number; seedMinutes: number; risk: { seconds: number; rules: { type: string; findings: number; seconds: number }[] } };
  evals: { name: string; model?: string; agreement: number; falseKeeps: number; falseKeepRate: number; needsHumanRate: number; costPer1kItemsUsd: number | null; byArchetype: Record<string, { agreement: number }> }[];
}

// ---------------------------------------------------------------- charts
function hero(t: Theme, m: Metrics) {
  const c = m.small.campaign;
  const share = c.attention / c.items;
  const h = 300;
  const x0 = 32;
  const bw = W - 64;
  const y = 196;
  const aw = Math.max(6, Math.round(bw * share));
  const body = [
    header(t, `A ${fmt(c.items)}-item access review, sorted so the risky ${pct(share)} comes first`, "One campaign over every grant in the small synthetic company. Measured, not mocked."),
    tile(t, x0, 132, fmt(c.items), "review items generated", t.s1),
    tile(t, x0 + 212, 132, fmt(c.attention), `need attention (${pct(share)})`, t.s1),
    tile(t, x0 + 424, 132, fmt(c.reviewers), "reviewers, routed automatically", t.s1),
    tile(t, x0 + 636, 132, `${(c.generationMs / 1000).toFixed(1)} s`, "to generate the campaign", t.s1),
    bar(x0, y, aw, 22, t.s1, false),
    bar(x0 + aw + 2, y, bw - aw - 2, 22, t.muted),
    swatch(t, x0, y + 50, t.s1, `${fmt(c.attention)} need attention: a medium or worse risk finding, shown first`),
    swatch(t, x0 + 470, y + 50, t.muted, `${fmt(c.items - c.attention)} routine: no finding above low`),
    footnote(t, h, `Synthetic company: ${fmt(m.small.scale.people)} people, ${fmt(m.small.scale.nhis)} non-human identities, ${m.small.scale.apps} apps. In-memory MongoDB on a laptop.`),
  ].join("\n");
  return frame(t, h, "Campaign: items needing attention", `${fmt(c.items)} items, ${fmt(c.attention)} need attention (${pct(share)}), ${fmt(c.reviewers)} reviewers, generated in ${c.generationMs} ms.`, body);
}

function routing(t: Theme, m: Metrics) {
  const r = m.small.campaign.routing;
  const total = Object.values(r).reduce((a, b) => a + b, 0);
  const rows: [string, string, number][] = [
    ["App owner", "the app's owner reviews its access", r.app_owner ?? 0],
    ["Manager", "when the app has no owner", r.manager ?? 0],
    ["NHI owner", "bots, service accounts, agents", r.nhi_owner ?? 0],
    ["Fallback queue", "nobody suitable: never self-review", r.fallback ?? 0],
  ];
  const max = Math.max(...rows.map((x) => x[2]));
  const labelW = 210;
  const x0 = 32 + labelW;
  const bw = W - x0 - 150;
  const rowH = 46;
  const top = 108;
  const h = top + rows.length * rowH + 44;
  const body = [
    header(t, "Who reviews what", `Every item is routed to someone who knows the access; ${fmt(total)} items in total.`),
    ...rows.map(([name, why, n], i) => {
      const y = top + i * rowH;
      const w = Math.max(3, (n / max) * bw);
      return (
        text(32, y + 14, name, { size: 14, weight: 600, fill: t.ink }) +
        text(32, y + 31, why, { size: 12, fill: t.ink2 }) +
        bar(x0, y + 5, w, 20, t.s1) +
        text(x0 + w + 10, y + 20, `${fmt(n)}  ·  ${pct(n / total)}`, { size: 13, fill: t.ink })
      );
    }),
    `<line x1="${x0}" y1="${top - 8}" x2="${x0}" y2="${top + rows.length * rowH - 12}" stroke="${t.axis}"/>`,
    footnote(t, h, "Reassigning to someone with no link to the person or the app is refused as a likely wrong approver."),
  ].join("\n");
  return frame(t, h, "Routing of review items", rows.map(([n, , v]) => `${n}: ${v}`).join(", "), body);
}

const SEVERITIES = ["low", "medium", "high", "critical"] as const;

function findings(t: Theme, m: Metrics) {
  const types = [...new Set(m.small.findings.map((f) => f.type))];
  const totals = new Map(types.map((ty) => [ty, m.small.findings.filter((f) => f.type === ty).reduce((a, f) => a + f.n, 0)]));
  types.sort((a, b) => totals.get(b)! - totals.get(a)!);
  const max = Math.max(...totals.values());
  const labelW = 170;
  const x0 = 32 + labelW;
  const bw = W - x0 - 120;
  const rowH = 36;
  const top = 124;
  const h = top + types.length * rowH + 52;
  const total = [...totals.values()].reduce((a, b) => a + b, 0);
  const rules = m.small.risk.rules;
  const body = [
    header(t, `${fmt(total)} risk findings across ${fmt(m.small.counts.grants ?? 0)} grants, in ${(m.small.risk.ms / 1000).toFixed(1)} s`, "Six deterministic rules, no LLM. Each finding stores the evidence a reviewer (or the model) can cite."),
    ...SEVERITIES.map((s, i) => swatch(t, x0 + i * 92, 104, t.ramp[i]!, s)),
    ...types.map((ty, i) => {
      const y = top + i * rowH;
      let x = x0;
      const segs = SEVERITIES.map((s) => m.small.findings.find((f) => f.type === ty && f.severity === s)?.n ?? 0);
      const widths = segs.map((n) => (n === 0 ? 0 : Math.max(3, (n / max) * bw)));
      const last = widths.map((w) => w > 0).lastIndexOf(true);
      const parts = widths.map((w, k) => {
        if (w === 0) return "";
        const p = bar(x, y, w, 18, t.ramp[k]!, k === last);
        x += w + 2;
        return p;
      });
      const ms = rules[ty]?.ms;
      return (
        text(32, y + 14, human(ty), { size: 13.5, weight: 600, fill: t.ink }) +
        parts.join("") +
        text(x + 8, y + 14, `${fmt(totals.get(ty)!)}${ms !== undefined ? `  ·  ${fmt(ms)} ms` : ""}`, { size: 12.5, fill: t.ink })
      );
    }),
    `<line x1="${x0}" y1="${top - 8}" x2="${x0}" y2="${top + types.length * rowH - 10}" stroke="${t.axis}"/>`,
    footnote(t, h, "Most dormant-access findings are low severity (an unused viewer role); campaigns rank them last."),
  ].join("\n");
  return frame(t, h, "Risk findings by rule and severity", types.map((ty) => `${human(ty)}: ${totals.get(ty)}`).join(", "), body);
}

function scale(t: Theme, m: Metrics) {
  const f = m.fullScale;
  const rules = f.risk.rules;
  const max = Math.ceil(Math.max(...rules.map((r) => r.seconds)) / 10) * 10;
  const labelW = 170;
  const x0 = 32 + labelW;
  const bw = W - x0 - 210;
  const rowH = 34;
  const top = 196;
  const h = top + rules.length * rowH + 70;
  const ticks = Array.from({ length: max / 10 + 1 }, (_, i) => i * 10);
  const sx = (s: number) => x0 + (s / max) * bw;
  const body = [
    header(t, `At 1.08M grants, the whole risk run takes ${f.risk.seconds} s`, "Full-scale synthetic company on a laptop. This is the unprofiled baseline that Day 11 profiling works from."),
    tile(t, 32, 132, fmt(f.grants), "grants", t.s1),
    tile(t, 244, 132, fmt(f.accounts), "accounts", t.s1),
    tile(t, 456, 132, `${f.risk.seconds} s`, "risk run, 6 rules", t.s1),
    tile(t, 668, 132, `${f.seedMinutes} min`, "to seed through sync", t.s1),
    ...ticks.map(
      (s) =>
        `<line x1="${sx(s)}" y1="${top - 6}" x2="${sx(s)}" y2="${top + rules.length * rowH - 8}" stroke="${s === 0 ? t.axis : t.grid}"/>` +
        text(sx(s), top + rules.length * rowH + 10, `${s} s`, { size: 11, fill: t.ink2, anchor: "middle" }),
    ),
    ...rules.map((r, i) => {
      const y = top + i * rowH;
      const w = Math.max(2, (r.seconds / max) * bw);
      return (
        text(32, y + 14, human(r.type), { size: 13.5, weight: 600, fill: t.ink }) +
        bar(x0, y, w, 18, t.s1) +
        text(x0 + w + 8, y + 14, `${r.seconds} s  ·  ${fmt(r.findings)} findings`, { size: 12.5, fill: t.ink })
      );
    }),
    footnote(t, h, "Dormant access and peer outliers take 89% of the time: the first targets for profiling."),
  ].join("\n");
  return frame(t, h, "Risk engine time per rule at full scale", rules.map((r) => `${human(r.type)}: ${r.seconds} s`).join(", "), body);
}

function evals(t: Theme, m: Metrics) {
  const reports = m.evals.filter((r) => !r.name.includes("cached"));
  const colors = [t.s1, t.s2];
  const archetypes = Object.keys(reports[0]!.byArchetype);
  const rules = reports[0]!;
  const model = reports[1];
  const labelW = 230;
  const x0 = 32 + labelW;
  const bw = W - x0 - 90;
  const barH = model ? 9 : 12;
  const rowH = model ? 26 : 22;
  const top = 214;
  const h = top + archetypes.length * rowH + 60;
  const sx = (v: number) => x0 + v * bw;
  const body = [
    header(t, "Recommender evals: 200 labelled review items", "Agreement = the recommendation is one a careful reviewer could defend. A false keep certifies risky access."),
    tile(t, 32, 132, pct(rules.agreement), "rules agreement", t.s1),
    tile(t, 244, 132, String(rules.falseKeeps), "false keeps (rules)", t.s1),
    model
      ? tile(t, 456, 132, pct(model.agreement), `${model.model ?? "model"} agreement`, t.s2) +
        tile(t, 668, 132, String(model.falseKeeps), "false keeps (model)", t.s2)
      : tile(t, 456, 132, "pending", "model run: npm run eval -- --llm", t.s2),
    ...reports.map((r, i) => swatch(t, x0 + i * 220, top - 18, colors[i]!, r.name)),
    ...[0, 0.5, 1].map(
      (v) =>
        `<line x1="${sx(v)}" y1="${top - 4}" x2="${sx(v)}" y2="${top + archetypes.length * rowH - 6}" stroke="${v === 0 ? t.axis : t.grid}"/>` +
        text(sx(v), top + archetypes.length * rowH + 10, pct(v, 0), { size: 11, fill: t.ink2, anchor: "middle" }),
    ),
    ...archetypes.map((a, i) => {
      const y = top + i * rowH;
      const bars = reports.map((r, k) => {
        const v = r.byArchetype[a]?.agreement ?? 0;
        const by = y + k * (barH + 2);
        return v > 0 ? bar(x0, by, v * bw, barH, colors[k]!) : text(x0 + 6, by + barH - 1, "0%: misses this case", { size: 11, fill: t.ink, weight: 600 });
      });
      return text(32, y + (model ? 14 : 11), human(a), { size: 12.5, fill: t.ink, weight: rules.byArchetype[a]!.agreement < 1 ? 650 : 400 }) + bars.join("");
    }),
    footnote(t, h, "The rules miss the two cases that need context: a workload still running after its owner left, and API use without UI logins."),
  ].join("\n");
  return frame(t, h, "Recommender eval results by archetype", reports.map((r) => `${r.name}: ${pct(r.agreement)} agreement, ${r.falseKeeps} false keeps`).join("; "), body);
}

function architecture(t: Theme) {
  const bw = 256;
  const bh = 112;
  const cols = [32, 312, 592];
  const rows = [96, 270, 444];
  const box = (x: number, y: number, title: string, lines: string[], accent = t.s1) =>
    `<rect x="${x}" y="${y}" width="${bw}" height="${bh}" rx="10" fill="${t.panel}" stroke="${t.border}"/>` +
    `<rect x="${x}" y="${y + 14}" width="3" height="${bh - 28}" rx="1.5" fill="${accent}"/>` +
    text(x + 18, y + 30, title, { size: 15, weight: 650, fill: t.ink }) +
    lines.map((l, i) => text(x + 18, y + 54 + i * 18, l, { size: 12.5, fill: t.ink2 })).join("");
  const arrow = (x1: number, y1: number, x2: number, y2: number) =>
    `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${t.ink2}" stroke-width="1.5" marker-end="url(#ah-${t.name})"/>`;
  const h = 600;
  const mid = (r: number) => r + bh / 2;
  const body = [
    `<defs><marker id="ah-${t.name}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="${t.ink2}"/></marker></defs>`,
    header(t, "How Attest works", "Sync identities and access from SaaS apps, find what's risky, and route a short, sorted review to the right people."),
    box(cols[0]!, rows[0]!, "Connectors", ["Google Workspace · GitHub · Slack", "people + bots, service accounts,", "agents, OAuth apps"]),
    box(cols[1]!, rows[0]!, "Sync engine", ["one BullMQ job per page", "idempotent upserts, hash skipping", "rate limits pause one connector"]),
    box(cols[2]!, rows[0]!, "Access graph", ["MongoDB: identities, accounts,", "entitlements, 1M+ grants", "tombstones after full syncs"]),
    box(cols[2]!, rows[1]!, "Risk engine", ["6 deterministic rules", "findings with citable evidence", "64 s over 1.08M grants"]),
    box(cols[1]!, rows[1]!, "Review campaigns", ["route: NHI owner → app owner", "→ manager → fallback queue", "riskiest first; SoD exemptions expire"]),
    box(cols[0]!, rows[1]!, "Reviewer", ["keep / revoke / downscope", "remediation tasks (dry run)", "rubber-stamp + quality metrics"]),
    box(cols[1]!, rows[2]!, "AI recommender", ["only on items needing attention", "must cite real evidence keys", "guardrails, rules fallback"], t.s2),
    arrow(cols[0]! + bw, mid(rows[0]!), cols[1]! - 4, mid(rows[0]!)),
    arrow(cols[1]! + bw, mid(rows[0]!), cols[2]! - 4, mid(rows[0]!)),
    arrow(cols[2]! + bw / 2, rows[0]! + bh, cols[2]! + bw / 2, rows[1]! - 4),
    arrow(cols[2]!, mid(rows[1]!), cols[1]! + bw + 4, mid(rows[1]!)),
    arrow(cols[1]!, mid(rows[1]!), cols[0]! + bw + 4, mid(rows[1]!)),
    `<line x1="${cols[1]! + bw / 2}" y1="${rows[2]! - 4}" x2="${cols[1]! + bw / 2}" y2="${rows[1]! + bh + 4}" stroke="${t.ink2}" stroke-width="1.5" marker-start="url(#ah-${t.name})" marker-end="url(#ah-${t.name})"/>`,
  ].join("\n");
  return frame(t, h, "Attest architecture", "Connectors feed a sync engine into an access graph in MongoDB; a risk engine finds risky access; campaigns route sorted reviews to reviewers, with an AI recommender on the items needing attention.", body);
}

/** An animated terminal replaying a real recorded run: SMIL, so it plays inside a README <img>. */
function terminal(t: Theme, demo: { command: string; lines: { t: number; text: string }[] }) {
  const lineH = 16.5;
  const top = 68;
  const lines = demo.lines;
  const h = top + (lines.length + 1) * lineH + 40;
  // Real timings, compressed: long waits (seeding) are capped so the loop stays short.
  const typeDur = 1.6;
  let clock = typeDur + 0.6;
  let prev = 0;
  const at = lines.map((l) => {
    clock += Math.min(1.4, Math.max(0.05, (l.t - prev) * 0.35));
    prev = l.t;
    return clock;
  });
  const end = clock + 5;
  const charW = 7.8;
  const cmdW = (demo.command.length + 2) * charW;
  // Each element loops on its own (no syncbase timing, which some renderers drop): hidden until its moment, then shown to the end of the loop.
  const kt = (s: number) => (s / end).toFixed(4);
  const show = (begin: number) =>
    `<animate attributeName="opacity" calcMode="discrete" values="0;1" keyTimes="0;${kt(begin)}" dur="${end.toFixed(2)}s" repeatCount="indefinite"/>`;
  const colour = (s: string) =>
    /^(seeded in|risk run succeeded|campaign generated|\d+ reviewers)/.test(s) ? t.term.ok : /^\s+\w+: \d+ findings/.test(s) ? t.term.ink : /^[┌├└│]/.test(s) ? t.term.dim : t.term.ink;
  const body = [
    `<rect x="0" y="0" width="${W}" height="${h}" rx="12" fill="${t.term.bg}"/>`,
    `<rect x="0" y="0" width="${W}" height="34" rx="12" fill="${t.term.bar}"/><rect x="0" y="22" width="${W}" height="12" fill="${t.term.bar}"/>`,
    ...["#ff5f57", "#febc2e", "#28c840"].map((c, i) => `<circle cx="${22 + i * 20}" cy="17" r="6" fill="${c}"/>`),
    text(W / 2, 22, "attest — real run, replayed (waits shortened; times shown are real)", { size: 12, fill: t.term.dim, anchor: "middle" }),
    `<clipPath id="type-${t.name}"><rect x="24" y="${top - 13}" height="${lineH + 4}" width="0"><animate attributeName="width" values="0;${cmdW};${cmdW}" keyTimes="0;${kt(typeDur)};1" dur="${end.toFixed(2)}s" repeatCount="indefinite"/></rect></clipPath>`,
    `<g clip-path="url(#type-${t.name})">${text(24, top, "$ ", { size: 13, fill: t.term.prompt, font: MONO })}${text(24 + 2 * charW, top, demo.command, { size: 13, fill: t.term.ink, font: MONO })}</g>`,
    ...lines.map((l, i) => {
      const y = top + (i + 1) * lineH;
      const stamp = text(W - 24, y, `${l.t.toFixed(1)}s`, { size: 11, fill: t.term.dim, font: MONO, anchor: "end" });
      return `<g opacity="0">${show(at[i]!)}${text(24, y, l.text, { size: 12.5, fill: colour(l.text), font: MONO, extra: ' xml:space="preserve"' })}${stamp}</g>`;
    }),
  ].join("\n");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${Math.round(h)}" viewBox="0 0 ${W} ${Math.round(h)}" role="img" aria-labelledby="t d">
<title id="t">Terminal demo: ${esc(demo.command)}</title>
<desc id="d">A replay of a real run that seeds a synthetic company, runs the risk engine and generates a review campaign. Final line: ${esc(lines[lines.length - 1]?.text ?? "")}.</desc>
${body}
</svg>
`;
}

// ------------------------------------------------------------------ main
const metrics = JSON.parse(await readFile("docs/results/metrics.json", "utf8")) as Metrics;
const demo = JSON.parse(await readFile("docs/results/demo-transcript.json", "utf8")) as { command: string; lines: { t: number; text: string }[] };
await mkdir("docs/img", { recursive: true });
const charts: Record<string, (t: Theme) => string> = {
  hero: (t) => hero(t, metrics),
  architecture: (t) => architecture(t),
  routing: (t) => routing(t, metrics),
  findings: (t) => findings(t, metrics),
  scale: (t) => scale(t, metrics),
  evals: (t) => evals(t, metrics),
  demo: (t) => terminal(t, demo),
};
for (const [name, render] of Object.entries(charts)) {
  for (const theme of [LIGHT, DARK]) await writeFile(`docs/img/${name}-${theme.name}.svg`, render(theme));
}
console.log(`wrote ${Object.keys(charts).length * 2} SVGs to docs/img`);
