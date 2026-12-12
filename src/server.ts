import { Redis } from "ioredis";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { connectMongo } from "./db/mongo.js";
import { ensureIndexes } from "./db/indexes.js";
import { shutdownTelemetry } from "./telemetry.js";

const config = loadConfig();
const { client, db } = await connectMongo(config.MONGO_URL, config.MONGO_DB);
await ensureIndexes(db);

const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });

const app = buildApp({
  logLevel: config.LOG_LEVEL,
  db,
  trustProxyHops: config.TRUST_PROXY_HOPS,
  ...(config.WEB_ROOT ? { webRoot: config.WEB_ROOT } : {}),
  ...(config.ADMIN_PASSWORD_HASH && config.SESSION_SECRET
    ? { auth: { passwordHash: config.ADMIN_PASSWORD_HASH, sessionSecret: config.SESSION_SECRET, secureCookie: config.COOKIE_SECURE } }
    : {}),
  checks: [
    { name: "mongo", ping: async () => void (await db.command({ ping: 1 })) },
    { name: "redis", ping: async () => void (await redis.ping()) },
  ],
});

async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, "shutting down");
  await app.close();
  await Promise.allSettled([client.close(), redis.quit()]);
  // The same module instance `--import` loaded, so this flushes the running SDK (a no-op when telemetry is off).
  await shutdownTelemetry();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ port: config.PORT, host: "0.0.0.0" });
