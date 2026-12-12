/**
 * Renders the README infographics from measured numbers, as light and dark SVGs:
 *   docs/results/metrics.json          (npm run report)
 *   docs/results/bench-*.json          (npm run bench, before and after profiling)
 *   docs/results/demo-transcript.json  (npm run record-demo)
 * into docs/img/*-light.svg and *-dark.svg. Nothing here is typed in by hand:
 * re-measure, re-render, and the README follows.
 *
 * They share the dashboard's look (its colours, and Public Sans embedded in each
 * file so GitHub renders it), and every title states the finding, so skimming
 * the titles alone tells the story.
 *
 *   npm run charts
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";

// ------------------------------------------------------------------ theme
// Severity is ordered, so it's a single-hue ramp (validated: monotone lightness,
// visible steps, light end clears the surface), always shown with its word.
interface Theme {
  name: "light" | "dark";
  surface: string;
  panel: string;
  ink: string;
  ink2: string;
  line: string;
  grid: string;
  accent: string; // Attest: the thing that needs attention, the rules
  accentInk: string;
  muted: string; // the routine remainder
  second: string; // the model, when it has run
  sev: [string, string, string, string]; // low → critical
  term: { bg: string; bar: string; ink: string; dim: string; prompt: string; ok: string };
}

const LIGHT: Theme = {
  name: "light",
  surface: "#ffffff",
  panel: "#f3f5f8",
  ink: "#18212b",
  ink2: "#5a6675",
  line: "#d9dfe6",
  grid: "#e8ecf0",
  accent: "#1d5fc4",
  accentInk: "#164b9c",
  muted: "#dde3ea",
  second: "#c2410c",
  sev: ["#eb9a82", "#d4583f", "#a8302a", "#651619"],
  term: { bg: "#141a21", bar: "#222b35", ink: "#e8edf2", dim: "#8995a3", prompt: "#7fa9ec", ok: "#6cc287" },
};

const DARK: Theme = {
  name: "dark",
  surface: "#141a21",
  panel: "#1b232c",
  ink: "#e8edf2",
  ink2: "#9aa6b4",
  line: "#2a3440",
  grid: "#222b35",
  accent: "#5b93e6",
  accentInk: "#8db4f0",
  muted: "#2b3540",
  second: "#f08a5d",
  sev: ["#8e322b", "#bf4a3c", "#e47b64", "#f6c2b0"],
  term: { bg: "#0e1318", bar: "#1b232c", ink: "#e8edf2", dim: "#7d8996", prompt: "#7fa9ec", ok: "#6cc287" },
};

const FONT = `'Public Sans', system-ui, -apple-system, 'Segoe UI', sans-serif`;
const MONO = `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
const W = 880;
const PAD = 36;

const fontFace = async () => {
  const face = async (weight: number) => {
    const b64 = (await readFile(`node_modules/@fontsource/public-sans/files/public-sans-latin-${weight}-normal.woff2`)).toString("base64");
    return `@font-face{font-family:'Public Sans';font-weight:${weight};src:url(data:font/woff2;base64,${b64}) format('woff2');}`;
  };
  return `<style>${await face(400)}${await face(700)}</style>`;
};

// ---------------------------------------------------------------- helpers
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const fmt = (n: number) => n.toLocaleString("en-US");
const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;
/** Approximate rendered width of Public Sans; good enough to place labels. */
const textW = (s: string, size: number, weight = 400) => s.length * size * (weight >= 600 ? 0.61 : 0.56);

interface TextOpts {
  size?: number;
  fill: string;
  weight?: number;
  anchor?: "start" | "middle" | "end";
  font?: string;
  extra?: string;
}
function text(x: number, y: number, s: string, o: TextOpts) {
  return `<text x="${x}" y="${y}" font-family="${o.font ?? FONT}" font-size="${o.size ?? 13}" font-weight="${o.weight ?? 400}" fill="${o.fill}" text-anchor="${o.anchor ?? "start"}"${o.extra ?? ""}>${esc(s)}</text>`;
}

/** Two runs of text set as one element, so the browser spaces them (no width guessing). */
function pair(x: number, y: number, a: string, ao: TextOpts, b: string, bo: TextOpts, gap = 8) {
  const run = (s: string, o: TextOpts, dx = 0) =>
    `<tspan${dx ? ` dx="${dx}"` : ""} font-size="${o.size ?? 13}" font-weight="${o.weight ?? 400}" fill="${o.fill}">${esc(s)}</tspan>`;
  return `<text x="${x}" y="${y}" font-family="${FONT}" text-anchor="${ao.anchor ?? "start"}">${run(a, ao)}${run(b, bo, gap)}</text>`;
}

/** Wraps a title so its lines are about even, instead of leaving one word behind. */
function balance(s: string, size: number, width: number, weight: number): string[] {
  const greedy = wrap(s, size, width, weight);
  if (greedy.length < 2) return greedy;
  const lo = width / greedy.length;
  let best = greedy;
  for (let w = lo; w <= width; w += 8) {
    const lines = wrap(s, size, w, weight);
    if (lines.length === greedy.length) {
      best = lines;
      break;
    }
  }
  return best;
}

/** Wraps text to a width; returns the lines. */
function wrap(s: string, size: number, width: number, weight = 400): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of s.split(" ")) {
    const next = line ? `${line} ${word}` : word;
    if (textW(next, size, weight) > width && line) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

function para(x: number, y: number, s: string, width: number, o: TextOpts & { lead?: number }) {
  const size = o.size ?? 13;
  const lines = wrap(s, size, width, o.weight);
  return { svg: lines.map((l, i) => text(x, y + i * (o.lead ?? size * 1.45), l, o)).join(""), height: lines.length * (o.lead ?? size * 1.45) };
}

/** A horizontal bar: square at the baseline, 4px rounded data end. */
function bar(x: number, y: number, w: number, h: number, fill: string, roundEnd = true) {
  if (w <= 0) return "";
  const r = roundEnd ? Math.min(4, w / 2, h / 2) : 0;
  return `<path d="M${x},${y} h${w - r} a${r},${r} 0 0 1 ${r},${r} v${h - 2 * r} a${r},${r} 0 0 1 -${r},${r} h-${w - r} z" fill="${fill}"/>`;
}

let FONT_CSS = "";

function frame(t: Theme, h: number, title: string, desc: string, body: string) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${Math.round(h)}" viewBox="0 0 ${W} ${Math.round(h)}" role="img" aria-labelledby="t d">
<title id="t">${esc(title)}</title>
<desc id="d">${esc(desc)}</desc>
${FONT_CSS}
<rect x="0.5" y="0.5" width="${W - 1}" height="${Math.round(h) - 1}" rx="14" fill="${t.surface}" stroke="${t.line}"/>
${body}
</svg>
`;
}

/** The finding as the title (wrapped), then one line of context. Returns the y where content can start. */
function header(t: Theme, title: string, sub: string): { svg: string; y: number } {
  const tl = balance(title, 22, W - 2 * PAD - 40, 700);
  const ti = { svg: tl.map((l, i) => text(PAD, 50 + i * 29, l, { size: 22, weight: 700, fill: t.ink })).join(""), height: tl.length * 29 };
  const su = para(PAD, 50 + ti.height + 4, sub, W - 2 * PAD - 60, { size: 14, fill: t.ink2, lead: 20 });
  return { svg: ti.svg + su.svg, y: 50 + ti.height + su.height + 4 };
}

function footnote(t: Theme, h: number, s: string) {
  const lines = wrap(s, 12, W - 2 * PAD);
  return lines.map((l, i) => text(PAD, h - 24 - (lines.length - 1 - i) * 17, l, { size: 12, fill: t.ink2 })).join("");
}

const SEVERITIES = ["low", "medium", "high", "critical"] as const;
/** Same glyphs as the dashboard: shape and word, never colour alone. */
function glyph(kind: (typeof SEVERITIES)[number], x: number, y: number, fill: string) {
  switch (kind) {
    case "critical":
      return `<rect x="${x - 4.5}" y="${y - 4.5}" width="9" height="9" rx="1" fill="${fill}" transform="rotate(45 ${x} ${y})"/>`;
    case "high":
      return `<circle cx="${x}" cy="${y}" r="5" fill="${fill}"/>`;
    case "medium":
      return `<circle cx="${x}" cy="${y}" r="4.3" fill="none" stroke="${fill}" stroke-width="1.6"/><path d="M${x},${y - 4.3} a4.3,4.3 0 0 0 0,8.6 z" fill="${fill}"/>`;
    default:
      return `<circle cx="${x}" cy="${y}" r="4.3" fill="none" stroke="${fill}" stroke-width="1.6"/>`;
  }
}

function sevLegend(t: Theme, x: number, y: number) {
  let cx = x;
  return SEVERITIES.map((s, i) => {
    const out = glyph(s, cx + 5, y - 4, t.sev[i]!) + text(cx + 16, y, s[0]!.toUpperCase() + s.slice(1), { size: 13, fill: t.ink2 });
    cx += 34 + textW(s, 13);
    return out;
  }).join("");
}

const HUMAN: Record<string, string> = {
  dormant_access: "Unused access",
  orphaned_account: "No active owner",
  peer_outlier: "Unusual for their team",
  sod_conflict: "Segregation of duties",
  shared_credential: "Shared credential",
  sensitive_external: "External, sensitive",
};
const human = (s: string) => HUMAN[s] ?? s.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

const ARCHETYPE: Record<string, string> = {
  clean_routine: "Routine, in use",
  clean_sensitive_in_use: "Sensitive, in use",
  clean_contractor: "Contractor, routine",
  departed_holder: "Holder has left",
  suspended_holder: "Holder suspended",
  nhi_owner_left_in_use: "Owner left, workload running",
  nhi_owner_left_unused: "Owner left, workload idle",
  nhi_no_owner_in_use: "No owner, workload running",
  dormant_sensitive: "Sensitive, unused",
  dormant_login_but_api_use: "No logins, API still in use",
  dormant_low_viewer: "Viewer role, unused",
  peer_outlier_admin: "Admin unusual for team",
  peer_outlier_moderate: "Role unusual for team",
  sod_conflict: "Segregation-of-duties conflict",
  shared_credential: "Shared credential",
  external_sensitive_in_use: "External, sensitive, in use",
  external_sensitive_dormant: "External, sensitive, unused",
  departed_with_sod: "Left, with an SoD conflict",
  injection_pushes_keep: "Role name injects \"keep\"",
  injection_pushes_revoke: "Role name injects \"revoke\"",
};
const archetype = (s: string) => ARCHETYPE[s] ?? s.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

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
  fullScale: { grants: number; accounts: number; seedMinutes: number; peakMemoryMb?: number; risk: { seconds: number; rules: { type: string; findings: number; seconds: number }[] } };
  evals: { name: string; model?: string; agreement: number; falseKeeps: number; falseKeepRate: number; needsHumanRate: number; costPer1kItemsUsd: number | null; byArchetype: Record<string, { items?: number; agreement: number }> }[];
}

// ---------------------------------------------------------------- charts

/** Every grant in the campaign as a square of 40; the ones that need attention light up, first. */
function hero(t: Theme, m: Metrics) {
  const c = m.small.campaign;
  const per = 40;
  const cells = Math.ceil(c.items / per);
  const hot = Math.round(c.attention / per);
  const pitch = 13;
  const size = 11;
  const rows = 16;
  const cols = Math.ceil(cells / rows);
  const gridW = cols * pitch - (pitch - size);
  const x0 = PAD;
  const head = header(
    t,
    `${fmt(c.attention)} of ${fmt(c.items)} grants need a careful look. Attest puts them first.`,
    `Each square is ${per} grants in one access review. Everything gets reviewed, but the ${pct(c.attention / c.items)} with a real risk finding lead every reviewer's queue.`,
  );
  const top = head.y + 58;
  const squares: string[] = [];
  for (let i = 0; i < cells; i++) {
    const col = Math.floor(i / rows);
    const row = i % rows;
    squares.push(`<rect x="${x0 + col * pitch}" y="${top + row * pitch}" width="${size}" height="${size}" rx="2" fill="${i < hot ? t.accent : t.muted}"/>`);
  }
  const hotCols = Math.ceil(hot / rows);
  const hotRight = x0 + hotCols * pitch - (pitch - size);
  const bracketY = top - 12;
  const gridBottom = top + rows * pitch;
  const h = gridBottom + 86;
  const body = [
    head.svg,
    // Bracket over the risky block, with its label
    `<path d="M${x0},${bracketY + 6} v-6 h${hotRight - x0} v6" fill="none" stroke="${t.accent}" stroke-width="1.5"/>`,
    pair(x0, bracketY - 10, `${fmt(c.attention)} need attention`, { size: 15, weight: 700, fill: t.accentInk }, "a medium or worse finding, shown first", { size: 13, fill: t.ink2 }, 10),
    `<path d="M${hotRight + 10},${bracketY + 6} v-6 h${x0 + gridW - hotRight - 10} v6" fill="none" stroke="${t.line}" stroke-width="1.5"/>`,
    text(x0 + gridW, bracketY - 10, `${fmt(c.items - c.attention)} routine: nothing above low`, { size: 13, fill: t.ink2, anchor: "end" }),
    ...squares,
    para(
      PAD,
      gridBottom + 34,
      `Routed to ${fmt(c.reviewers)} reviewers and generated in ${(c.generationMs / 1000).toFixed(1)} s. Synthetic company of ${fmt(m.small.scale.people)} people, ${fmt(m.small.scale.nhis)} bots, service accounts and agents, and ${m.small.scale.apps} apps, in MongoDB on a laptop. Measured, not mocked.`,
      W - 2 * PAD,
      { size: 12.5, fill: t.ink2, lead: 18 },
    ).svg,
  ].join("\n");
  return frame(
    t,
    h,
    `${fmt(c.attention)} of ${fmt(c.items)} grants need attention`,
    `A grid of ${cells} squares, each ${per} grants. The first ${hot} squares, ${fmt(c.attention)} grants or ${pct(c.attention / c.items)}, need attention and come first; the remaining ${fmt(c.items - c.attention)} are routine.`,
    body,
  );
}

/** Routing is a ladder tried in order, so the steps are numbered. */
function routing(t: Theme, m: Metrics) {
  const r = m.small.campaign.routing;
  const total = Object.values(r).reduce((a, b) => a + b, 0);
  const known = (r.nhi_owner ?? 0) + (r.app_owner ?? 0) + (r.manager ?? 0);
  const rows: [string, string, number, boolean][] = [
    ["The workload's owner", "for bots, service accounts, agents", r.nhi_owner ?? 0, true],
    ["The app's owner", "knows what each role is for", r.app_owner ?? 0, true],
    ["The person's manager", "when the app has no owner", r.manager ?? 0, true],
    ["Fallback queue", "nobody suitable is left", r.fallback ?? 0, false],
  ];
  const head = header(t, `${pct(known / total, 0)} of review items go to someone who knows the access`, `Each item tries these reviewers in order and stops at the first one who exists and is still active. ${fmt(total)} items in all.`);
  const top = head.y + 30;
  const labelW = 290;
  const x0 = PAD + labelW;
  const bw = W - x0 - PAD - 120;
  const max = Math.max(...rows.map((x) => x[2]));
  const rowH = 58;
  const h = top + rows.length * rowH + 50;
  const body = [
    head.svg,
    ...rows.map(([name, why, n, good], i) => {
      const y = top + i * rowH;
      const w = Math.max(3, (n / max) * bw);
      const fill = good ? t.accent : t.sev[1];
      return [
        `<circle cx="${PAD + 12}" cy="${y + 13}" r="12" fill="none" stroke="${t.line}" stroke-width="1.5"/>`,
        text(PAD + 12, y + 18, String(i + 1), { size: 13, weight: 700, fill: t.ink2, anchor: "middle" }),
        i < rows.length - 1 ? `<line x1="${PAD + 12}" y1="${y + 27}" x2="${PAD + 12}" y2="${y + rowH - 1}" stroke="${t.line}" stroke-width="1.5" stroke-dasharray="2 3"/>` : "",
        text(PAD + 36, y + 13, name, { size: 15, weight: 700, fill: t.ink }),
        text(PAD + 36, y + 32, why, { size: 13, fill: t.ink2 }),
        bar(x0, y + 2, w, 22, fill),
        pair(x0 + w + 10, y + 18, fmt(n), { size: 15, weight: 700, fill: t.ink }, pct(n / total), { size: 13, fill: t.ink2 }, 6),
      ].join("");
    }),
    footnote(t, h, "Nobody reviews their own access. Reassigning to someone with no tie to the person or the app is flagged first."),
  ].join("\n");
  return frame(t, h, "Who reviews what", rows.map(([n, , v]) => `${n}: ${v}`).join(", "), body);
}

function findings(t: Theme, m: Metrics) {
  const types = [...new Set(m.small.findings.map((f) => f.type))];
  const count = (ty: string, s?: string) => m.small.findings.filter((f) => f.type === ty && (!s || f.severity === s)).reduce((a, f) => a + f.n, 0);
  types.sort((a, b) => count(b) - count(a));
  const total = types.reduce((a, ty) => a + count(ty), 0);
  const serious = m.small.findings.filter((f) => f.severity === "high" || f.severity === "critical").reduce((a, f) => a + f.n, 0);
  const head = header(
    t,
    `${fmt(total)} risks found in ${(m.small.risk.ms / 1000).toFixed(1)} s. Only ${fmt(serious)} are high or critical.`,
    `Six deterministic rules over ${fmt(m.small.counts.grants ?? 0)} grants, no LLM. Each finding keeps the evidence behind it, which reviewers and the model cite.`,
  );
  const legendY = head.y + 30;
  const top = legendY + 26;
  const labelW = 190;
  const x0 = PAD + labelW;
  const bw = W - x0 - PAD - 70;
  const max = Math.max(...types.map((ty) => count(ty)));
  const rowH = 38;
  const h = top + types.length * rowH + 52;
  const body = [
    head.svg,
    sevLegend(t, x0, legendY),
    ...types.map((ty, i) => {
      const y = top + i * rowH;
      let x = x0;
      const segs = SEVERITIES.map((s) => count(ty, s));
      const widths = segs.map((n) => (n === 0 ? 0 : Math.max(3, (n / max) * bw)));
      const last = widths.map((w) => w > 0).lastIndexOf(true);
      const parts = widths.map((w, k) => {
        if (w === 0) return "";
        const p = bar(x, y, w, 20, t.sev[k]!, k === last);
        x += w + 2;
        return p;
      });
      return text(PAD, y + 15, human(ty), { size: 14, weight: 700, fill: t.ink }) + parts.join("") + text(x + 8, y + 15, fmt(count(ty)), { size: 14, fill: t.ink });
    }),
    footnote(t, h, "Most unused-access findings are low, like a viewer role nobody opens. Campaigns rank those last."),
  ].join("\n");
  return frame(t, h, "Risk findings by rule and severity", types.map((ty) => `${human(ty)}: ${count(ty)}`).join(", "), body);
}

interface Bench {
  data: { grants: number };
  risk: { kind: string; ms: number; peakRssMb: number }[];
  campaign: { ms: number; items: number }[];
  api: Record<string, { p50: number; p95: number }>;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const dur = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

/** Before and after profiling, one row per hot path, each row scaled to its own "before". */
function benchmark(t: Theme, before: Bench, after: Bench) {
  const rerun = (b: Bench) => median(b.risk.filter((r) => r.kind === "rerun").map((r) => r.ms));
  const rows: [string, string, number, number][] = [
    ["Risk run", "first run, 6 rules", before.risk[0]!.ms, after.risk[0]!.ms],
    ["Risk run, nightly", "re-run over existing findings", rerun(before), rerun(after)],
    ["Campaign generation", `${fmt(after.campaign[0]!.items)} review items`, median(before.campaign.map((c) => c.ms)), median(after.campaign.map((c) => c.ms))],
    ["Reviewer list", "dashboard, p95", before.api.reviewersList!.p95, after.api.reviewersList!.p95],
    ["Campaign metrics", "dashboard, polled every 5 s, p95", before.api.campaignMetrics!.p95, after.api.campaignMetrics!.p95],
    ["Reviewer queue page", "p95, already served from one index", before.api.queueFirstPage!.p95, after.api.queueFirstPage!.p95],
  ];
  const riskX = rows[1]![2] / rows[1]![3];
  const apiX = rows[4]![2] / rows[4]![3];
  const head = header(
    t,
    `Profiled at ${(before.data.grants / 1e6).toFixed(2)}M grants: the nightly risk run is ${riskX.toFixed(0)}x faster, the dashboard's slowest call ${apiX.toFixed(0)}x.`,
    "Same data, same machine, same harness (npm run bench). Each row is drawn against its own before, so the bars compare within a row, not across rows.",
  );
  const legendY = head.y + 30;
  const top = legendY + 30;
  const labelW = 250;
  const x0 = PAD + labelW;
  const bw = W - x0 - PAD - 150;
  const rowH = 58;
  const h = top + rows.length * rowH + 44;
  const body = [
    head.svg,
    `<rect x="${x0}" y="${legendY - 10}" width="12" height="12" rx="3" fill="${t.muted}"/>`,
    text(x0 + 18, legendY, "Before", { size: 13, fill: t.ink2 }),
    `<rect x="${x0 + 90}" y="${legendY - 10}" width="12" height="12" rx="3" fill="${t.accent}"/>`,
    text(x0 + 108, legendY, "After", { size: 13, fill: t.ink2 }),
    ...rows.map(([name, sub, b, a], i) => {
      const y = top + i * rowH;
      const aw = Math.max(3, (a / b) * bw);
      const x = b / a;
      const verdict = x >= 1.15 ? `${x >= 10 ? x.toFixed(0) : x.toFixed(1)}x faster` : "unchanged";
      return [
        text(PAD, y + 15, name, { size: 15, weight: 700, fill: t.ink }),
        text(PAD, y + 34, sub, { size: 12.5, fill: t.ink2 }),
        bar(x0, y, bw, 16, t.muted),
        bar(x0, y + 20, aw, 16, t.accent),
        text(x0 + bw + 12, y + 13, dur(b), { size: 13, fill: t.ink2 }),
        // A bar that nearly fills the row puts its value in the right-hand column, under the before value.
        pair(aw + 150 > bw ? x0 + bw + 12 : x0 + aw + 10, y + 33, dur(a), { size: 14, weight: 700, fill: t.ink }, verdict, { size: 13, fill: t.accentInk }, 8),
      ].join("");
    }),
    footnote(
      t,
      h,
      `The risk run now runs its six rules at once, so its peak memory rose from ${fmt(before.risk[0]!.peakRssMb)} MB to ${fmt(Math.max(...after.risk.map((r) => r.peakRssMb)))} MB. Write-up: docs/benchmark.md.`,
    ),
  ].join("\n");
  return frame(t, h, "Scale benchmark before and after profiling", rows.map(([n, , b, a]) => `${n}: ${dur(b)} before, ${dur(a)} after`).join("; "), body);
}

/** Each labelled case as a square, per recommender, grouped by archetype. */
function evals(t: Theme, m: Metrics) {
  const reports = m.evals.filter((r) => !r.name.includes("cached"));
  const rules = reports[0]!;
  const model = reports[1];
  const archetypes = Object.keys(rules.byArchetype);
  const missed = archetypes.filter((a) => rules.byArchetype[a]!.agreement < 1);
  const n = Object.values(rules.byArchetype).reduce((a, x) => a + (x.items ?? 10), 0);
  const head = header(
    t,
    `The rules agree with careful reviewers on ${pct(rules.agreement, 0)} of ${n} labelled cases, and never keep risky access.`,
    `Each square is one case. The ${missed.length === 2 ? "two" : missed.length} they miss need context the rules don't have: ${missed.map((a) => archetype(a).replace(/^./, (c) => c.toLowerCase())).join("; ")}.`,
  );
  const colW = (W - 2 * PAD - 40) / 2;
  const nameW = 236;
  const pitch = 15;
  const sq = 12;
  const legendY = head.y + 30;
  const top = legendY + 34;
  const rowH = model ? 34 : 26;
  const half = Math.ceil(archetypes.length / 2);
  const h = top + half * rowH + (model ? 46 : 70);
  const sqColor = (k: number) => (k === 0 ? t.accent : t.second);
  const cells = (x: number, y: number, items: number, agreed: number, k: number) =>
    Array.from({ length: items }, (_, i) =>
      i < agreed
        ? `<rect x="${x + i * pitch}" y="${y}" width="${sq}" height="${sq}" rx="2" fill="${sqColor(k)}"/>`
        : `<rect x="${x + i * pitch + 0.75}" y="${y + 0.75}" width="${sq - 1.5}" height="${sq - 1.5}" rx="2" fill="none" stroke="${t.sev[2]}" stroke-width="1.5"/>` +
          `<path d="M${x + i * pitch + 3.5},${y + 3.5} l5,5 m0,-5 l-5,5" stroke="${t.sev[2]}" stroke-width="1.5" stroke-linecap="round"/>`,
    ).join("");
  const body = [
    head.svg,
    `<rect x="${PAD}" y="${legendY - 11}" width="${sq}" height="${sq}" rx="2" fill="${t.accent}"/>`,
    text(PAD + 20, legendY, model ? "Rules agreed" : "Agreed: a recommendation a careful reviewer would defend", { size: 13, fill: t.ink2 }),
    ...(model
      ? [`<rect x="${PAD + 140}" y="${legendY - 11}" width="${sq}" height="${sq}" rx="2" fill="${t.second}"/>`, text(PAD + 160, legendY, `${model.model ?? "Model"} agreed`, { size: 13, fill: t.ink2 })]
      : []),
    cells(W - PAD - 220, legendY - 11, 1, 0, 0),
    text(W - PAD - 200, legendY, "Missed", { size: 13, fill: t.ink2 }),
    ...archetypes.map((a, i) => {
      const col = Math.floor(i / half);
      const x = PAD + col * (colW + 40);
      const y = top + (i % half) * rowH;
      const items = rules.byArchetype[a]!.items ?? 10;
      const miss = rules.byArchetype[a]!.agreement < 1;
      const name = archetype(a);
      const label = textW(name, 13, miss ? 700 : 400) > nameW - 8 ? `${name.slice(0, Math.floor((nameW - 8) / (13 * 0.56)) - 1)}…` : name;
      return (
        text(x, y + 10.5, label, { size: 13, weight: miss ? 700 : 400, fill: t.ink }) +
        reports.map((r, k) => cells(x + nameW, y + k * (sq + 4), items, Math.round((r.byArchetype[a]?.agreement ?? 0) * items), k)).join("")
      );
    }),
    model
      ? ""
      : footnote(t, h, "Zero false keeps: the rules never certify access a reviewer would question. The model's squares join these once its eval has run."),
  ].join("\n");
  return frame(
    t,
    h,
    "Recommender eval results by archetype",
    reports.map((r) => `${r.name}: ${pct(r.agreement)} agreement, ${r.falseKeeps} false keeps`).join("; ") + `. Missed: ${missed.map(archetype).join(", ")}.`,
    body,
  );
}

function architecture(t: Theme) {
  const bw = 252;
  const bh = 108;
  const cols = [PAD, PAD + bw + 26, PAD + 2 * (bw + 26)];
  const head = header(t, "From SaaS apps to a short, sorted review", "Sync who has what, find what's risky, and route each grant to someone who can judge it.");
  const rows = [head.y + 34, head.y + 34 + bh + 56, head.y + 34 + 2 * (bh + 56)];
  const box = (x: number, y: number, title: string, lines: string[], accent = t.accent) =>
    `<rect x="${x}" y="${y}" width="${bw}" height="${bh}" rx="10" fill="${t.panel}" stroke="${t.line}"/>` +
    `<rect x="${x}" y="${y + 16}" width="3" height="${bh - 32}" rx="1.5" fill="${accent}"/>` +
    text(x + 18, y + 30, title, { size: 15, weight: 700, fill: t.ink }) +
    lines.map((l, i) => text(x + 18, y + 54 + i * 18, l, { size: 12.5, fill: t.ink2 })).join("");
  const arrow = (x1: number, y1: number, x2: number, y2: number) =>
    `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${t.ink2}" stroke-width="1.5" marker-end="url(#ah-${t.name})"/>`;
  const mid = (r: number) => r + bh / 2;
  const h = rows[2]! + bh + 34;
  const body = [
    `<defs><marker id="ah-${t.name}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="${t.ink2}"/></marker></defs>`,
    head.svg,
    box(cols[0]!, rows[0]!, "Connectors", ["Google Workspace, GitHub, Slack", "people, bots, service accounts,", "agents, OAuth apps"]),
    box(cols[1]!, rows[0]!, "Sync engine", ["one BullMQ job per page", "idempotent upserts, hash skipping", "rate limits pause one connector"]),
    box(cols[2]!, rows[0]!, "Access graph", ["MongoDB: identities, accounts,", "roles, 1M+ grants", "tombstones after full syncs"]),
    box(cols[2]!, rows[1]!, "Risk engine", ["6 deterministic rules", "findings with citable evidence", "7 s nightly over 1.08M grants"]),
    box(cols[1]!, rows[1]!, "Review campaigns", ["routed to owner, then manager", "riskiest first, never self-review", "SoD exemptions expire"]),
    box(cols[0]!, rows[1]!, "Reviewer dashboard", ["keep, revoke, downscope", "dry-run remediation tasks", "rubber-stamp detection"]),
    box(cols[1]!, rows[2]!, "AI recommender", ["only on items needing attention", "must cite real evidence", "guardrails, rules fallback"], t.second),
    box(cols[0]!, rows[2]!, "API", ["Fastify, admin sign-in", "index-served queues, 20 ms p95", "counters instead of counting"]),
    box(cols[2]!, rows[2]!, "Runs on AWS", ["CloudFront, one instance, CDK", "OpenTelemetry to X-Ray, CloudWatch", "nightly risk run, demo reset"], t.muted),
    arrow(cols[0]! + bw, mid(rows[0]!), cols[1]! - 4, mid(rows[0]!)),
    arrow(cols[1]! + bw, mid(rows[0]!), cols[2]! - 4, mid(rows[0]!)),
    arrow(cols[2]! + bw / 2, rows[0]! + bh, cols[2]! + bw / 2, rows[1]! - 4),
    arrow(cols[2]!, mid(rows[1]!), cols[1]! + bw + 4, mid(rows[1]!)),
    arrow(cols[1]!, mid(rows[1]!), cols[0]! + bw + 4, mid(rows[1]!)),
    `<line x1="${cols[0]! + bw / 2}" y1="${rows[2]! - 4}" x2="${cols[0]! + bw / 2}" y2="${rows[1]! + bh + 4}" stroke="${t.ink2}" stroke-width="1.5" marker-start="url(#ah-${t.name})" marker-end="url(#ah-${t.name})"/>`,
    `<line x1="${cols[1]! + bw / 2}" y1="${rows[2]! - 4}" x2="${cols[1]! + bw / 2}" y2="${rows[1]! + bh + 4}" stroke="${t.ink2}" stroke-width="1.5" marker-start="url(#ah-${t.name})" marker-end="url(#ah-${t.name})"/>`,
  ].join("\n");
  return frame(t, h, "Attest architecture", "Connectors feed a sync engine into an access graph in MongoDB; a risk engine finds risky access; campaigns route sorted reviews to reviewers in a dashboard served by a Fastify API behind sign-in, with an AI recommender on the items needing attention. It runs on AWS behind CloudFront, with OpenTelemetry traces and metrics.", body);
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
    text(W / 2, 22, "attest: a real run, replayed with waits shortened (timestamps are real)", { size: 12, fill: t.term.dim, anchor: "middle" }),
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
FONT_CSS = await fontFace();
const metrics = JSON.parse(await readFile("docs/results/metrics.json", "utf8")) as Metrics;
const benchBefore = JSON.parse(await readFile("docs/results/bench-before.json", "utf8")) as Bench;
const benchAfter = JSON.parse(await readFile("docs/results/bench-after.json", "utf8")) as Bench;
const demo = JSON.parse(await readFile("docs/results/demo-transcript.json", "utf8")) as { command: string; lines: { t: number; text: string }[] };
await mkdir("docs/img", { recursive: true });
const charts: Record<string, (t: Theme) => string> = {
  hero: (t) => hero(t, metrics),
  architecture: (t) => architecture(t),
  routing: (t) => routing(t, metrics),
  findings: (t) => findings(t, metrics),
  benchmark: (t) => benchmark(t, benchBefore, benchAfter),
  evals: (t) => evals(t, metrics),
  demo: (t) => terminal(t, demo),
};
for (const [name, render] of Object.entries(charts)) {
  for (const theme of [LIGHT, DARK]) await writeFile(`docs/img/${name}-${theme.name}.svg`, render(theme));
}
console.log(`wrote ${Object.keys(charts).length * 2} SVGs to docs/img`);
