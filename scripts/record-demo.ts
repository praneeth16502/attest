/**
 * Records a real run of the one-command demo, with the time each line of
 * output appeared, into docs/results/demo-transcript.json. `npm run charts`
 * turns it into an animated terminal SVG for the README.
 *
 *   npm run record-demo
 */
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";

const command = "npm run seed -- --scale small --memory --risk --campaign";
const t0 = performance.now();
const lines: { t: number; text: string }[] = [];
const child = spawn("npx", ["tsx", "scripts/seed.ts", "--scale", "small", "--memory", "--risk", "--campaign"], {
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
});
for (const stream of [child.stdout, child.stderr]) {
  createInterface({ input: stream }).on("line", (text) => {
    lines.push({ t: Math.round(performance.now() - t0) / 1000, text });
    process.stdout.write(`${text}\n`);
  });
}
const code: number = await new Promise((resolve) => child.on("close", resolve));
if (code !== 0) throw new Error(`demo exited with ${code}`);
await writeFile("docs/results/demo-transcript.json", JSON.stringify({ command, recordedAt: new Date().toISOString(), lines }, null, 2));
console.log(`\nrecorded ${lines.length} lines in ${(performance.now() - t0) / 1000} s`);
