/**
 * Records the narrated demo video: drives the real dashboard in a headless
 * browser along a storyboard, writes frames on a fixed timeline (so the result
 * is frame-exact and repeatable), voices each shot with macOS `say`, and hands
 * frames, subtitles and narration to scripts/video/encode.swift for an MP4.
 *
 *   npm run demo -- --port 3020 > /tmp/demo.txt     # one terminal; keep its output
 *   npm run video -- --url http://localhost:3020 --terminal /tmp/demo.txt
 *
 * macOS only (say, afconvert, AVFoundation). --voice picks any installed voice:
 * a downloaded "Premium" voice sounds far better than the default.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import puppeteer, { type Page } from "puppeteer-core";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "http://localhost:3020" },
    terminal: { type: "string" },
    out: { type: "string", default: "dist-video" },
    voice: { type: "string", default: "Samantha" },
    rate: { type: "string", default: "172" },
    repo: { type: "string", default: "github.com/praneeth16502/attest" },
    /** The demo's admin password, when it runs with --password (as the hosted one does). */
    password: { type: "string" },
  },
});
const BASE = values.url!;
const WORK = path.resolve(values.out!);
const ROOT = process.cwd();

// The browser renders 1536×768 CSS px at 1.25×: 1920×960, above a 120 px subtitle band → 1920×1080.
// That height keeps a recommendation and its evidence on screen together.
const VW = 1536;
const VH = 768;
const SCALE = 1.25;
const LEAD_MS = 350; // narration starts this long after its shot does
const TAIL_MS = 650; // and the shot lingers this long after it ends

const BROWSERS = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].filter((p): p is string => Boolean(p));

interface Frame {
  file: string;
  ms: number;
}
interface Subtitle {
  start: number;
  end: number;
  text: string;
}

let session = "";
async function api<T>(p: string): Promise<T> {
  const res = await fetch(`${BASE}/api${p}`, { headers: session ? { cookie: session } : {} });
  if (!res.ok) throw new Error(`${p}: ${res.status}`);
  return (await res.json()) as T;
}

/** Speaks `text` into a WAV and returns its length in ms. */
function speak(text: string, file: string): number {
  const aiff = file.replace(/\.wav$/, ".aiff");
  execFileSync("say", ["-v", values.voice!, "-r", values.rate!, "-o", aiff, text]);
  execFileSync("afconvert", ["-f", "WAVE", "-d", "LEI16@44100", "-c", "1", aiff, file]);
  rmSync(aiff);
  return Math.round((pcm(file).length / 2 / 44100) * 1000);
}

/** The PCM samples of a 16-bit mono WAV (walks the chunks; afconvert adds some besides fmt and data). */
function pcm(file: string): Buffer {
  const b = readFileSync(file);
  for (let i = 12; i < b.length; ) {
    const id = b.toString("ascii", i, i + 4);
    const size = b.readUInt32LE(i + 4);
    if (id === "data") return b.subarray(i + 8, i + 8 + size);
    i += 8 + size + (size % 2);
  }
  throw new Error(`no data chunk in ${file}`);
}

function wav(samples: Buffer, rate = 44100): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + samples.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(samples.length, 40);
  return Buffer.concat([h, samples]);
}

/** One sentence at a time, each on screen for its share of the spoken time. */
function subtitlesFor(text: string, start: number, ms: number): Subtitle[] {
  const parts = text.match(/[^.!?]+[.!?]+(\s|$)/g)?.map((s) => s.trim()) ?? [text];
  const total = parts.reduce((a, s) => a + s.length, 0);
  let t = start;
  return parts.map((s) => {
    const d = (s.length / total) * ms;
    const sub = { start: Math.round(t), end: Math.round(t + d), text: s };
    t += d;
    return sub;
  });
}

const FINDING_LINE: Record<string, string> = {
  peer_outlier: "This one is unusual for its team: few of this person's peers hold this role.",
  dormant_access: "This access hasn't been used in months.",
  orphaned_account: "The person who owns this account has left.",
  shared_credential: "Several people share this one account.",
  sensitive_external: "An outside account holds sensitive access.",
  sod_conflict: "This person holds two duties that shouldn't sit together.",
};
const REC_PHRASE: Record<string, string> = { revoke: "revoke it", downscope: "cut it back to a smaller role", keep: "keep it", needs_human: "look closer" };
const REC_KEY: Record<string, string> = { revoke: "r", downscope: "d", keep: "k" };

async function main() {
  const executablePath = BROWSERS.find((p) => existsSync(p));
  if (!executablePath) throw new Error("No Chromium-family browser found. Set CHROME_PATH.");
  const terminalLines = values.terminal ? readFileSync(values.terminal, "utf8").trimEnd().split("\n") : [];

  if (values.password) {
    const res = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: values.password }) });
    if (!res.ok) throw new Error(`sign-in failed: ${res.status}`);
    session = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  }
  const campaigns = await api<{ _id: string }[]>("/campaigns").catch(() => {
    throw new Error(`No Attest API at ${BASE}. Start it with \`npm run demo -- --port 3020\` first.`);
  });
  const campaignId = campaigns[0]!._id;
  const reviewers = await api<{ reviewerId: string; name: string }[]>(`/campaigns/${campaignId}/reviewers`);
  const busiest = reviewers.find((r) => r.reviewerId !== "unassigned")!;
  const firstPage = await api<{ items: { _id: string; findingTypes: string[]; recommendation: { value: string } }[] }>(
    `/campaigns/${campaignId}/queue?reviewer=${busiest.reviewerId}&limit=2`,
  );
  const top = firstPage.items[0]!;
  // A reviewer with a segregation-of-duties conflict near the top of their queue.
  let sod: { reviewerId: string; itemId: string } | undefined;
  for (const r of reviewers.slice(0, 120)) {
    if (r.reviewerId === "unassigned") continue;
    const q = await api<{ items: { _id: string; findingTypes: string[] }[] }>(`/campaigns/${campaignId}/queue?reviewer=${r.reviewerId}&priority=attention&limit=30`);
    const hit = q.items.find((x) => x.findingTypes.includes("sod_conflict"));
    if (hit) {
      sod = { reviewerId: r.reviewerId, itemId: hit._id };
      break;
    }
  }
  if (!sod) throw new Error("no segregation-of-duties item found in the first reviewers' queues");

  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(path.join(WORK, "frames"), { recursive: true });

  const browser = await puppeteer.launch({ executablePath, headless: true, args: ["--hide-scrollbars", "--force-color-profile=srgb"] });
  const page = await browser.newPage();
  await page.setViewport({ width: VW, height: VH, deviceScaleFactor: SCALE });
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);

  const frames: Frame[] = [];
  const subtitles: Subtitle[] = [];
  const voice: { at: number; file: string }[] = [];
  let clock = 0;
  let cursor = { x: VW / 2, y: VH / 2 };

  const snap = async (ms: number) => {
    const file = `frames/${String(frames.length).padStart(4, "0")}.png`;
    writeFileSync(path.join(WORK, file), await page.screenshot({ type: "png" }));
    frames.push({ file, ms });
    clock += ms;
  };
  const hold = (ms: number) => {
    if (ms <= 0) return;
    frames[frames.length - 1]!.ms += ms;
    clock += ms;
  };
  const settle = async () => {
    await page.waitForNetworkIdle({ idleTime: 150, timeout: 8000 }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 80));
  };
  /** Page furniture the video adds: a pointer and a key badge, redrawn after every navigation. */
  const furnish = () =>
    page.evaluate(
      (x, y) => {
        if (document.getElementById("vcursor")) return;
        const s = document.createElement("style");
        s.textContent = `
          #vcursor { position: fixed; left: 0; top: 0; z-index: 99999; pointer-events: none; width: 22px; height: 22px; filter: drop-shadow(0 1px 1.5px rgba(0,0,0,.35)); }
          #vkey { position: fixed; right: 22px; top: 18px; z-index: 99999; pointer-events: none; display: none; align-items: center; gap: 10px;
                  padding: 8px 12px; border-radius: 10px; background: #18212b; color: #fff; font: 600 15px "Public Sans", system-ui, sans-serif; }
          #vkey kbd { min-width: 30px; text-align: center; padding: 3px 8px; border-radius: 6px; background: #fff; color: #18212b; font: 700 16px "IBM Plex Mono", monospace; box-shadow: 0 2px 0 #8a95a3; }
          .toast { bottom: 22px !important; }`;
        document.head.append(s);
        const c = document.createElement("div");
        c.id = "vcursor";
        c.innerHTML = `<svg viewBox="0 0 22 22"><path d="M3 2 L3 18 L7.5 13.8 L10.6 20.4 L13.4 19.2 L10.4 12.8 L16.5 12.6 Z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>`;
        c.style.transform = `translate(${x}px, ${y}px)`;
        const k = document.createElement("div");
        k.id = "vkey";
        document.body.append(c, k);
      },
      cursor.x,
      cursor.y,
    );
  const setCursor = (x: number, y: number) => page.evaluate((x, y) => (document.getElementById("vcursor")!.style.transform = `translate(${x}px, ${y}px)`), x, y);
  /** Glides the pointer to the centre of `selector` (eased, 12 frames), then moves the real mouse there. */
  const glide = async (selector: string, opts: { dx?: number; dy?: number } = {}) => {
    const box = await (await page.waitForSelector(selector, { timeout: 8000 }))!.boundingBox();
    const to = { x: box!.x + (opts.dx ?? box!.width / 2), y: box!.y + (opts.dy ?? box!.height / 2) };
    const from = cursor;
    for (let i = 1; i <= 12; i++) {
      const e = 1 - Math.pow(1 - i / 12, 3);
      await setCursor(from.x + (to.x - from.x) * e, from.y + (to.y - from.y) * e);
      await snap(33);
    }
    cursor = to;
    await page.mouse.move(to.x, to.y);
    await settle();
  };
  const key = async (k: string, label: string) => {
    await page.evaluate((label) => {
      const el = document.getElementById("vkey")!;
      el.innerHTML = `pressed <kbd>${label}</kbd>`;
      el.style.display = "flex";
    }, label);
    await snap(450);
    await page.keyboard.press(k as Parameters<Page["keyboard"]["press"]>[0]);
    await settle();
    await snap(700);
    await page.evaluate(() => (document.getElementById("vkey")!.style.display = "none"));
  };
  /** A shot: its narration is spoken from LEAD_MS after it starts; it lasts at least as long. */
  let n = 0;
  const shot = async (narration: string, act: () => Promise<void>) => {
    const start = clock;
    const file = `voice-${++n}.wav`;
    const ms = narration ? speak(narration, path.join(WORK, file)) : 0;
    if (narration) {
      voice.push({ at: start + LEAD_MS, file });
      subtitles.push(...subtitlesFor(narration, start + LEAD_MS, ms));
    }
    await act();
    hold(start + (narration ? LEAD_MS + ms + TAIL_MS : 0) - clock);
  };
  const card = async (html: string) => {
    const file = path.join(WORK, `card-${n + 1}.html`);
    const font = (w: number) => `file://${ROOT}/node_modules/@fontsource/public-sans/${w}.css`;
    writeFileSync(
      file,
      `<!doctype html><html><head><link rel="stylesheet" href="${font(400)}"><link rel="stylesheet" href="${font(700)}">
       <link rel="stylesheet" href="file://${ROOT}/node_modules/@fontsource/ibm-plex-mono/400.css">
       <style>html,body{margin:0;height:100%;background:#eef1f4;color:#18212b;font-family:"Public Sans",sans-serif}
       .c{height:100%;display:flex;flex-direction:column;justify-content:center;padding:0 110px;box-sizing:border-box}</style></head>
       <body>${html}</body></html>`,
    );
    await page.goto(`file://${file}`, { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);
    await furnish();
  };

  // ------------------------------------------------------------------ 0. title
  const mark = `<svg viewBox="0 0 32 32" width="56" height="56"><rect width="32" height="32" rx="7" fill="#1d5fc4"/><path d="M9 16.5l4.5 4.5L23 11.5" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  await card(`<div class="c">${mark}<h1 style="font-size:64px;margin:28px 0 10px;letter-spacing:-0.01em">Attest</h1>
    <p style="font-size:28px;margin:0;color:#5a6675;max-width:24em">Access reviews people can trust: the risky few first, every recommendation backed by evidence.</p></div>`);
  await page.evaluate(() => (document.getElementById("vcursor")!.style.display = "none"));
  await shot("", async () => snap(2600));

  // ------------------------------------------------------------------ 1. terminal
  await card(`<div style="height:100%;display:flex;align-items:center;justify-content:center">
    <div style="width:1080px;border-radius:14px;background:#141a21;box-shadow:0 20px 50px rgba(24,33,43,.25);overflow:hidden">
      <div style="height:40px;background:#232b35;display:flex;align-items:center;gap:9px;padding:0 16px">
        <i style="width:13px;height:13px;border-radius:50%;background:#ff5f57"></i><i style="width:13px;height:13px;border-radius:50%;background:#febc2e"></i><i style="width:13px;height:13px;border-radius:50%;background:#28c840"></i></div>
      <pre id="t" style="margin:0;padding:24px 28px 30px;min-height:330px;font:18px/1.55 'IBM Plex Mono',monospace;color:#d7dee7;white-space:pre-wrap"></pre></div></div>`);
  await page.evaluate(() => (document.getElementById("vcursor")!.style.display = "none"));
  const termLines = ["$ npm run demo", ...terminalLines.filter((l) => !/^Press Ctrl\+C/.test(l))];
  await shot(
    "Every quarter, companies ask managers to re-approve everyone's access, and most of it gets rubber-stamped. " +
      "This is a synthetic company: five thousand identities across thirty apps, and one in five isn't a person. Bots, service accounts, AI agents. " +
      "Attest has synced it all through its real connector engine, and run six risk rules.",
    async () => {
      for (let i = 1; i <= termLines.length; i++) {
        await page.evaluate((text) => (document.getElementById("t")!.textContent = text), termLines.slice(0, i).join("\n"));
        await snap(i === 1 ? 1100 : 900);
      }
    },
  );

  // ------------------------------------------------------------------ 2. the queue
  if (session) {
    const [name, value] = session.split("=") as [string, string];
    await page.setCookie({ name, value, url: BASE });
  }
  await page.goto(BASE, { waitUntil: "networkidle0" });
  await page.waitForSelector(".item h2");
  await furnish();
  await settle();
  await shot(
    "The review campaign has thirty-nine thousand items. Instead of a wall of rows, each reviewer's queue opens on the few that carry risk: across the company, the four percent that need a careful look.",
    async () => {
      await snap(500);
      await glide(".queue-head h1", { dx: 40 });
      await snap(1200);
      await glide(".queue li:nth-of-type(3)", { dx: 120 });
    },
  );

  // ------------------------------------------------------------------ 3. evidence
  const findingLine = FINDING_LINE[top.findingTypes[0] ?? ""] ?? "This access carries a risk finding.";
  await shot(
    `${findingLine} The recommendation is to ${REC_PHRASE[top.recommendation.value] ?? "act on it"}, and every reason cites a real piece of evidence. ` +
      "Point at a citation, and the fact it rests on lights up. When the AI model is switched on, it has to cite evidence the same way, or the rules take over.",
    async () => {
      await glide(".recommendation .rec-word");
      await snap(1400);
      // Pointing at a citation scrolls its evidence row into view if it's hidden; the pointer follows it there.
      await glide(".cite");
      await snap(1200);
      await glide("tr.lit", { dx: 260 });
      await snap(2400);
    },
  );

  // ------------------------------------------------------------------ 4. decide
  const recKey = REC_KEY[top.recommendation.value] ?? "r";
  await shot("One key acts on it. A remediation task is created, and the next item opens. Keyboard only, so a careful review stays fast.", async () => {
    await page.mouse.move(VW - 4, 4);
    await glide(".decide .buttons button.primary");
    await key(recKey, recKey.toUpperCase());
    await snap(1800);
  });

  // ------------------------------------------------------------------ 5. segregation of duties
  await page.waitForSelector(".toast:empty", { timeout: 6000 }).catch(() => undefined);
  await shot(
    "This is a segregation-of-duties conflict: one person can create vendors and approve payments to them. " +
      "Keeping it isn't a single keystroke. It takes a reason and an end date, and the conflict comes back for review when the exemption runs out.",
    async () => {
      await glide(".acting select");
      await page.select(".acting select", sod.reviewerId);
      await page.waitForSelector(`[data-id="${sod.itemId}"]`, { timeout: 8000 });
      await settle();
      await snap(500);
      await glide(`[data-id="${sod.itemId}"] .row`, { dx: 140 });
      await page.click(`[data-id="${sod.itemId}"] .row`);
      await settle();
      await snap(2400);
      await key("k", "K");
      const reason = "Covering vendor payments while the AP lead is on leave";
      await glide(".exempt textarea", { dx: 60, dy: 20 });
      for (let i = 6; i <= reason.length + 5; i += 6) {
        await page.type(".exempt textarea", reason.slice(i - 6, i), { delay: 0 });
        await snap(70);
      }
      await snap(1600);
      await glide(".exempt button[type=submit]");
      await page.click(".exempt button[type=submit]");
      await settle();
      await snap(2200);
    },
  );

  // ------------------------------------------------------------------ 6. campaign health
  await shot(
    "Campaign health shows whether the review is real: how many keeps were rubber stamps, and where reviewers overrode the recommendation.",
    async () => {
      await glide(".views button:nth-child(2)");
      await page.click(".views button:nth-child(2)");
      await settle();
      await snap(1200);
      await glide(".measures > div:nth-child(3) dt, .measures > div:nth-child(3)", { dx: 30, dy: 14 });
      await snap(2200);
      await glide(".measures > div:nth-child(4)", { dx: 30, dy: 14 });
    },
  );

  // ------------------------------------------------------------------ 7. scale
  await card(`<div style="height:100%;display:flex;align-items:center;justify-content:center">
    <img src="file://${ROOT}/docs/img/benchmark-light.svg" style="height:600px"></div>`);
  await page.evaluate(() => (document.getElementById("vcursor")!.style.display = "none"));
  await shot(
    "And it scales. At a million grants, I profiled the hot paths. The nightly risk run went from forty-five seconds to seven, and the dashboard's slowest call from two seconds to thirty-five milliseconds.",
    async () => snap(1000),
  );

  // ------------------------------------------------------------------ 8. end card
  await card(`<div class="c">${mark}<h1 style="font-size:52px;margin:28px 0 14px">Attest</h1>
    <p style="font-size:26px;margin:0 0 30px;color:#5a6675">Sync, risk engine, review campaigns, AI recommender with guardrails, 1M-grant benchmark.</p>
    <p style="font:24px 'IBM Plex Mono',monospace;margin:0;color:#164b9c">${values.repo}</p></div>`);
  await page.evaluate(() => (document.getElementById("vcursor")!.style.display = "none"));
  await shot("The code, the benchmarks and the design decisions are all in the repo.", async () => snap(1500));
  hold(1200);

  await browser.close();

  // One narration track: each shot's voice at its offset, silence between.
  const total = clock;
  const track = Buffer.alloc(Math.ceil((total / 1000) * 44100) * 2);
  for (const v of voice) pcm(path.join(WORK, v.file)).copy(track, Math.round((v.at / 1000) * 44100) * 2);
  writeFileSync(path.join(WORK, "narration.wav"), wav(track));
  writeFileSync(
    path.join(WORK, "manifest.json"),
    JSON.stringify({ width: 1920, height: 1080, pageHeight: VH * SCALE, fps: 30, frames, subtitles, audio: "narration.wav" }, null, 1),
  );
  console.log(`${frames.length} frames, ${(total / 1000).toFixed(1)} s, ${subtitles.length} subtitles → ${WORK}`);
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
