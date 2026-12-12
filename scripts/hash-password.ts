/**
 * Prints the scrypt hash for ADMIN_PASSWORD_HASH and a fresh SESSION_SECRET.
 *   npm run hash-password            # prompts, input hidden
 *   echo -n secret | npm run hash-password -- --stdin
 */
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { hashPassword } from "../src/auth.js";

async function readPassword(): Promise<string> {
  if (process.argv.includes("--stdin") || !process.stdin.isTTY) {
    let s = "";
    for await (const chunk of process.stdin) s += chunk;
    return s.replace(/\r?\n$/, "");
  }
  process.stdout.write("Admin password: ");
  const rl = createInterface({ input: process.stdin, terminal: true });
  // Hide what's typed.
  (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = () => {};
  const pw = await new Promise<string>((resolve) => rl.question("", resolve));
  rl.close();
  process.stdout.write("\n");
  return pw;
}

const pw = await readPassword();
if (pw.length < 12) {
  console.error("use at least 12 characters");
  process.exit(1);
}
console.log(`ADMIN_PASSWORD_HASH='${await hashPassword(pw)}'`);
console.log(`SESSION_SECRET='${randomBytes(32).toString("base64url")}'`);
