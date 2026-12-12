import { createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { instruments } from "./observability.js";

/**
 * A single admin sign-in, which is all the project needs (no SSO, no user table).
 *
 * - The password is stored only as an scrypt hash (`npm run hash-password`).
 * - A session is a signed, expiring token in an HttpOnly, SameSite=Strict
 *   cookie: no server-side session store, and other sites can't send it.
 * - Failed attempts are limited per client address.
 *
 * Who is reviewing (the dashboard's "Reviewing as") is a separate question:
 * the signed-in admin picks a reviewer and acts for them, and every decision
 * records that reviewer as its actor.
 */
export interface AuthOptions {
  /** `scrypt$N$r$p$salt$hash`, from `hashPassword`. */
  passwordHash: string;
  /** HMAC key for session tokens: at least 32 characters. */
  sessionSecret: string;
  ttlHours?: number;
  /** Send the cookie only over HTTPS. On wherever TLS terminates in front of the app. */
  secureCookie?: boolean;
  now?: () => number;
}

const COOKIE = "attest_session";
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60_000;

const scrypt = (password: string, salt: Buffer, keylen: number, opts: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => scryptCb(password, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))));

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const [N, r, p] = [2 ** 15, 8, 1];
  const key = await scrypt(password, salt, 32, { N, r, p, maxmem: 64 * 1024 * 1024 });
  return ["scrypt", N, r, p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split("$");
  if (alg !== "scrypt" || !n || !r || !p || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const key = await scrypt(password, Buffer.from(salt, "base64url"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: 64 * 1024 * 1024,
  });
  return timingSafeEqual(key, expected);
}

const sign = (secret: string, payload: string) => createHmac("sha256", secret).update(payload).digest("base64url");

export function issueSession(secret: string, expiresAt: number): string {
  const payload = Buffer.from(JSON.stringify({ sub: "admin", exp: expiresAt })).toString("base64url");
  return `${payload}.${sign(secret, payload)}`;
}

export function readSession(secret: string, token: string | undefined, now: number): { sub: string; exp: number } | null {
  if (!token) return null;
  const [payload, mac] = token.split(".");
  if (!payload || !mac) return null;
  const expected = Buffer.from(sign(secret, payload));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const s = z.object({ sub: z.string(), exp: z.number() }).parse(JSON.parse(Buffer.from(payload, "base64url").toString()));
    return s.exp > now ? s : null;
  } catch {
    return null;
  }
}

function cookieValue(req: FastifyRequest, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

/** Paths under /api that work without a session. */
const OPEN = new Set(["/api/auth/login", "/api/auth/logout", "/api/auth/me"]);

export function registerAuth(app: FastifyInstance, opts: AuthOptions): void {
  const now = opts.now ?? Date.now;
  const ttlMs = (opts.ttlHours ?? 12) * 3_600_000;
  const failures = new Map<string, number[]>();

  const setCookie = (reply: FastifyReply, value: string, maxAgeS: number) =>
    reply.header(
      "set-cookie",
      [`${COOKIE}=${value}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${maxAgeS}`, ...(opts.secureCookie ? ["Secure"] : [])].join("; "),
    );
  const session = (req: FastifyRequest) => readSession(opts.sessionSecret, cookieValue(req, COOKIE), now());

  // Every API route needs a session; health probes and the dashboard's static files don't.
  app.addHook("onRequest", async (req, reply) => {
    const path = req.url.split("?")[0]!;
    if (!path.startsWith("/api/") || OPEN.has(path)) return;
    if (!session(req)) return reply.code(401).send({ error: "unauthenticated", message: "sign in first" });
  });

  app.post("/api/auth/login", async (req, reply) => {
    const t = now();
    const recent = (failures.get(req.ip) ?? []).filter((x) => t - x < FAILURE_WINDOW_MS);
    if (recent.length >= MAX_FAILURES) {
      instruments.signIns.add(1, { outcome: "locked_out" });
      return reply.code(429).send({ error: "too_many_attempts", message: "too many failed sign-ins: try again in 15 minutes" });
    }
    const body = z.object({ password: z.string().min(1).max(200) }).safeParse(req.body);
    if (!body.success || !(await verifyPassword(body.data.password, opts.passwordHash))) {
      failures.set(req.ip, [...recent, t]);
      instruments.signIns.add(1, { outcome: "rejected" });
      return reply.code(401).send({ error: "bad_credentials", message: "that password isn't right" });
    }
    failures.delete(req.ip);
    instruments.signIns.add(1, { outcome: "ok" });
    setCookie(reply, issueSession(opts.sessionSecret, t + ttlMs), Math.floor(ttlMs / 1000));
    req.log.info({ event: "admin_sign_in" }, "admin signed in");
    return { user: "admin", expiresAt: new Date(t + ttlMs).toISOString() };
  });

  app.post("/api/auth/logout", async (_req, reply) => {
    setCookie(reply, "", 0);
    return { ok: true };
  });

  app.get("/api/auth/me", async (req, reply) => {
    const s = session(req);
    // `required` tells the dashboard to show the sign-in screen rather than an error.
    if (!s) return reply.code(401).send({ error: "unauthenticated", required: true });
    return { user: s.sub, expiresAt: new Date(s.exp).toISOString() };
  });
}
