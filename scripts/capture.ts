/**
 * Records the dashboard walkthrough shown in the README: drives a headless
 * Chromium-family browser through a short storyboard against a running
 * `npm run demo`, writes docs/img/walkthrough.gif and one still PNG.
 *
 *   npm run demo            # in one terminal
 *   npm run capture         # in another
 *
 * Needs a Chrome, Brave, Edge or Chromium install; set CHROME_PATH if it isn't
 * found. No ffmpeg: frames are encoded to GIF in-process.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import gifenc from "gifenc";
import { PNG } from "pngjs";
import puppeteer, { type Page } from "puppeteer-core";

const { GIFEncoder, quantize, applyPalette } = gifenc;

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "http://localhost:3000" },
    out: { type: "string", default: "docs/img" },
  },
});
const BASE = values.url!;
const OUT = values.out!;
const W = 1280;
const H = 800;
const CAPTION_H = 56;

const BROWSERS = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter((p): p is string => Boolean(p));

interface Frame {
  png: Buffer;
  ms: number;
}

async function api<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE}/api${path}`);
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return (await res.json()) as T;
}

/** A reviewer whose first page of attention items includes a segregation-of-duties conflict. */
async function findSodReviewer(campaignId: string): Promise<{ reviewerId: string; itemId: string } | undefined> {
  const reviewers = await api<{ reviewerId: string }[]>(`/campaigns/${campaignId}/reviewers`);
  for (const r of reviewers.slice(0, 80)) {
    if (r.reviewerId === "unassigned") continue;
    const q = await api<{ items: { _id: string; findingTypes: string[] }[] }>(
      `/campaigns/${campaignId}/queue?reviewer=${r.reviewerId}&priority=attention&limit=60`,
    );
    const hit = q.items.find((x) => x.findingTypes.includes("sod_conflict"));
    if (hit) return { reviewerId: r.reviewerId, itemId: hit._id };
  }
  return undefined;
}

async function main() {
  const executablePath = BROWSERS.find((p) => existsSync(p));
  if (!executablePath) throw new Error("No Chromium-family browser found. Set CHROME_PATH.");
  const campaigns = await api<{ _id: string }[]>("/campaigns").catch(() => {
    throw new Error(`No Attest API at ${BASE}. Start it with \`npm run demo\` first.`);
  });
  const campaignId = campaigns[0]!._id;
  const sod = await findSodReviewer(campaignId);

  mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({ executablePath, headless: true, args: ["--hide-scrollbars", "--force-color-profile=srgb"] });
  const page = await browser.newPage();
  await page.setViewport({ width: W, height: H + CAPTION_H, deviceScaleFactor: 1 });
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  await page.goto(BASE, { waitUntil: "networkidle0" });
  await page.waitForSelector(".item h2");
  await page.addStyleTag({
    content: `
      .shell { height: calc(100vh - ${CAPTION_H}px) !important; }
      .toast { bottom: ${CAPTION_H + 18}px !important; }
      #cap { position: fixed; left: 0; right: 0; bottom: 0; height: ${CAPTION_H}px; display: flex; align-items: center; gap: 14px;
             padding: 0 24px; background: #18212b; color: #fff; font: 500 16px/1.3 "Public Sans", sans-serif; }
      #cap b { font-weight: 700; color: #9dc0f5; min-width: 1.2em; }
      #key { margin-left: auto; font: 500 13px "IBM Plex Mono", monospace; color: #c6cfda; }
      #key kbd { display: inline-block; min-width: 26px; text-align: center; padding: 3px 7px; border-radius: 5px; background: #fff; color: #18212b;
                 font-weight: 600; box-shadow: 0 2px 0 #8a95a3; margin-left: 6px; }
    `,
  });
  await page.evaluate(() => {
    const el = document.createElement("div");
    el.id = "cap";
    el.innerHTML = `<b></b><span></span><span id="key"></span>`;
    document.body.append(el);
  });

  const frames: Frame[] = [];
  let step = 0;
  const caption = (text: string, key = "") =>
    page.evaluate(
      (n, t, k) => {
        const cap = document.getElementById("cap")!;
        cap.querySelector("b")!.textContent = n;
        cap.querySelector("span")!.textContent = t;
        document.getElementById("key")!.innerHTML = k ? `pressed <kbd>${k}</kbd>` : "";
      },
      String(++step),
      text,
      key,
    );
  const settle = async () => {
    await page.waitForNetworkIdle({ idleTime: 120, timeout: 8000 }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 80));
  };
  const shot = async (ms: number) => frames.push({ png: Buffer.from(await page.screenshot({ type: "png" })), ms });
  const clearToast = () => page.waitForSelector(".toast:empty", { timeout: 6000 }).catch(() => undefined);
  const still = async (name: string) => {
    await page.setViewport({ width: W, height: H + CAPTION_H, deviceScaleFactor: 2 });
    await settle();
    writeFileSync(`${OUT}/${name}.png`, await page.screenshot({ type: "png", clip: { x: 0, y: 0, width: W, height: H } }));
    await page.setViewport({ width: W, height: H + CAPTION_H, deviceScaleFactor: 1 });
    await settle();
  };
  const press = async (key: string, label: string, text: string, holdMs: number) => {
    await caption(text, label);
    await shot(500);
    await page.keyboard.press(key as Parameters<Page["keyboard"]["press"]>[0]);
    await settle();
    await shot(holdMs);
  };

  // 1. The queue
  await caption("Each reviewer gets their own queue, riskiest first. Routine grants sink to the bottom.");
  await shot(3000);

  // 2. Citations light up evidence
  const chips = await page.$$(".cite");
  if (chips.length > 0) {
    await caption("The recommendation cites its evidence. Hover a citation and the fact it rests on lights up.");
    await shot(1400);
    for (const chip of chips.slice(0, 2)) {
      await chip.hover();
      await shot(1500);
    }
    await page.mouse.move(5, 5);
  }

  // 3. Decide with the keyboard
  await press("r", "R", "Decide from the keyboard. R revokes, a remediation task is created, the next item opens.", 2600);
  await page.keyboard.press("ArrowDown");
  await settle();
  await press("d", "D", "D downscopes: keep the access, at a smaller role.", 2200);

  // 4. SoD keep needs an exemption
  if (sod) {
    await clearToast();
    await page.select(".acting select", sod.reviewerId);
    await page.waitForSelector(`[data-id="${sod.itemId}"]`, { timeout: 8000 });
    await page.click(`[data-id="${sod.itemId}"] .row`);
    await settle();
    await caption("A segregation-of-duties conflict: one person can both create vendors and approve payments.");
    await shot(2600);
    await still("sod-conflict");
    await press("k", "K", "Keeping it isn't one keystroke. It takes a reason and an end date, then comes back for review.", 1600);
    const reason = "Covering vendor payments while the AP lead is on leave";
    for (let i = 8; i <= reason.length; i += 8) {
      await page.type(".exempt textarea", reason.slice(i - 8, i), { delay: 0 });
      await shot(110);
    }
    await page.type(".exempt textarea", reason.slice(reason.length - (reason.length % 8)));
    await shot(1600);
    await page.click(".exempt button[type=submit]");
    await settle();
    await shot(1800);
  }

  // 5. Reassign to someone unrelated is flagged
  await caption("Reassigning to someone with no tie to the app or the person gets flagged before it happens.");
  await page.click(".decide button.quiet");
  await page.type(".reassign input", "Lars", { delay: 0 });
  await settle();
  await shot(1200);
  const person = await page.$(".people button");
  if (person) {
    await person.click();
    await settle();
    await shot(3000);
  }

  // 6. Campaign health
  await clearToast();
  await page.click(".views button:nth-child(2)");
  await settle();
  await caption("Campaign health: is the review being done properly, or just done?");
  await shot(3400);

  // 7. Remediation
  await page.click(".views button:nth-child(3)");
  await settle();
  await caption("Every revoke and downscope becomes a dry-run task. Attest describes the change; it never makes it.");
  await shot(3200);

  await browser.close();
  writeGif(`${OUT}/walkthrough.gif`, frames);
}

/** Encodes frames (dropping exact repeats) with a palette per frame. */
function writeGif(path: string, frames: Frame[]) {
  const gif = GIFEncoder();
  let prev: Buffer | undefined;
  const merged: Frame[] = [];
  for (const f of frames) {
    if (prev && f.png.equals(prev)) merged[merged.length - 1]!.ms += f.ms;
    else merged.push({ ...f });
    prev = f.png;
  }
  if (process.env.FRAMES_DIR) merged.forEach((f, i) => writeFileSync(`${process.env.FRAMES_DIR}/f${String(i).padStart(2, "0")}-${f.ms}.png`, f.png));
  for (const f of merged) {
    const { width, height, data } = PNG.sync.read(f.png);
    const palette = quantize(data, 256, { format: "rgb565" });
    gif.writeFrame(applyPalette(data, palette, "rgb565"), width, height, { palette, delay: f.ms });
  }
  gif.finish();
  const bytes = gif.bytes();
  writeFileSync(path, bytes);
  const secs = merged.reduce((s, f) => s + f.ms, 0) / 1000;
  console.log(`${path}: ${merged.length} frames, ${secs.toFixed(1)} s, ${(bytes.length / 1e6).toFixed(1)} MB`);
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
