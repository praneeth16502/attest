import { z } from "zod";

const ConfigSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  MONGO_URL: z.string().url().default("mongodb://localhost:27017"),
  MONGO_DB: z.string().min(1).default("attest"),
  REDIS_URL: z.string().url().default("redis://localhost:6379"),
  /** From `npm run hash-password`. Set together with SESSION_SECRET to require sign-in. */
  ADMIN_PASSWORD_HASH: z.string().startsWith("scrypt$").optional(),
  SESSION_SECRET: z.string().min(32).optional(),
  /** Mark the session cookie Secure: on whenever the app is served over HTTPS. */
  COOKIE_SECURE: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  /**
   * Proxies in front of the app (CloudFront: 1). The client address is then taken that many
   * entries from the end of X-Forwarded-For, which a client can't forge. 0: use the socket's.
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  /** Serve the built dashboard from this folder. */
  WEB_ROOT: z.string().optional(),
}).superRefine((c, ctx) => {
  if (Boolean(c.ADMIN_PASSWORD_HASH) !== Boolean(c.SESSION_SECRET)) {
    ctx.addIssue({ code: "custom", path: ["SESSION_SECRET"], message: "set ADMIN_PASSWORD_HASH and SESSION_SECRET together" });
  }
  if (c.NODE_ENV === "production" && !c.ADMIN_PASSWORD_HASH) {
    ctx.addIssue({ code: "custom", path: ["ADMIN_PASSWORD_HASH"], message: "production requires sign-in: run npm run hash-password" });
  }
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${issues}`);
  }
  return parsed.data;
}
