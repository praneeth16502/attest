/**
 * Prints a digest of every finding's content (not its ids or timestamps), so a
 * change to the risk engine can be checked for identical output:
 *
 *   npm run findings:digest > before.txt   # old code, after a risk run
 *   npm run findings:digest > after.txt    # new code, after a risk run
 *   diff before.txt after.txt
 */
import { createHash } from "node:crypto";
import { loadConfig } from "../src/config.js";
import { C } from "../src/db/collections.js";
import { connectMongo } from "../src/db/mongo.js";

const config = loadConfig();
const { client, db } = await connectMongo(config.MONGO_URL, config.MONGO_DB);
try {
  const rows: string[] = [];
  const byType = new Map<string, number>();
  for await (const f of db
    .collection(C.findings)
    .find({}, { projection: { fingerprint: 1, type: 1, severity: 1, status: 1, identityId: 1, appId: 1, accountIds: 1, grantIds: 1, evidence: 1 } })) {
    const { _id, ...content } = f;
    rows.push(`${f.fingerprint} ${createHash("sha1").update(JSON.stringify(content)).digest("hex").slice(0, 16)}`);
    byType.set(`${f.type}/${f.status}`, (byType.get(`${f.type}/${f.status}`) ?? 0) + 1);
  }
  rows.sort();
  const all = createHash("sha1").update(rows.join("\n")).digest("hex");
  console.log(`# ${rows.length} findings, digest ${all}`);
  for (const [k, n] of [...byType].sort()) console.log(`# ${k}: ${n}`);
  for (const r of rows) console.log(r);
} finally {
  await client.close();
}
