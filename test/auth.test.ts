import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { hashPassword, issueSession, readSession, verifyPassword } from "../src/auth.js";
import { loadConfig } from "../src/config.js";

const SECRET = "x".repeat(40);
const PASSWORD = "correct horse battery";

describe("admin sign-in", () => {
  let app: FastifyInstance;
  let clock = Date.parse("2026-12-12T09:00:00Z");

  beforeAll(async () => {
    app = buildApp({ auth: { passwordHash: await hashPassword(PASSWORD), sessionSecret: SECRET, now: () => clock } });
    app.get("/api/ping", async () => ({ pong: true }));
    await app.ready();
  });
  afterAll(() => app.close());

  const login = (password: string, ip = "10.0.0.1") =>
    app.inject({ method: "POST", url: "/api/auth/login", payload: { password }, remoteAddress: ip });
  const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers["set-cookie"]).split(";")[0]!;

  it("hashes with scrypt and verifies only the right password", async () => {
    const h = await hashPassword(PASSWORD);
    expect(h).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(await verifyPassword(PASSWORD, h)).toBe(true);
    expect(await verifyPassword("wrong", h)).toBe(false);
    expect(await verifyPassword(PASSWORD, "garbage")).toBe(false);
  });

  it("rejects a tampered or expired session token", () => {
    const t = issueSession(SECRET, 2_000);
    expect(readSession(SECRET, t, 1_000)?.sub).toBe("admin");
    expect(readSession(SECRET, t, 3_000)).toBeNull();
    expect(readSession("y".repeat(40), t, 1_000)).toBeNull();
    const [payload, mac] = t.split(".");
    const forged = Buffer.from(JSON.stringify({ sub: "admin", exp: 9e15 })).toString("base64url");
    expect(readSession(SECRET, `${forged}.${mac}`, 1_000)).toBeNull();
    expect(readSession(SECRET, payload, 1_000)).toBeNull();
  });

  it("keeps the API closed until sign-in, then opens it with an HttpOnly, SameSite=Strict cookie", async () => {
    expect((await app.inject({ url: "/api/ping" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/healthz" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/auth/me" })).json()).toMatchObject({ required: true });

    expect((await login("nope")).statusCode).toBe(401);
    const ok = await login(PASSWORD);
    expect(ok.statusCode).toBe(200);
    expect(String(ok.headers["set-cookie"])).toMatch(/HttpOnly; SameSite=Strict; Max-Age=43200/);

    const cookie = cookieOf(ok);
    expect((await app.inject({ url: "/api/ping", headers: { cookie } })).json()).toEqual({ pong: true });
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie } })).json()).toMatchObject({ user: "admin" });

    // 12 hours later the same cookie no longer works.
    clock += 12 * 3_600_000 + 1;
    expect((await app.inject({ url: "/api/ping", headers: { cookie } })).statusCode).toBe(401);
  });

  it("logs out by clearing the cookie", async () => {
    const res = await app.inject({ method: "POST", url: "/api/auth/logout" });
    expect(String(res.headers["set-cookie"])).toMatch(/^attest_session=; .*Max-Age=0/);
  });

  it("locks an address out after 10 failed attempts, even for the right password", async () => {
    for (let i = 0; i < 10; i++) expect((await login("wrong", "10.0.0.9")).statusCode).toBe(401);
    expect((await login(PASSWORD, "10.0.0.9")).statusCode).toBe(429);
    expect((await login(PASSWORD, "10.0.0.10")).statusCode).toBe(200);
    // The window slides: 15 minutes later the address may try again.
    clock += 15 * 60_000 + 1;
    expect((await login(PASSWORD, "10.0.0.9")).statusCode).toBe(200);
  });

  it("behind one proxy, limits by the address the proxy saw, not one the client wrote", async () => {
    const proxied = buildApp({ trustProxyHops: 1 });
    proxied.get("/ip", async (req) => ({ ip: req.ip }));
    const res = await proxied.inject({ url: "/ip", remoteAddress: "130.176.0.1", headers: { "x-forwarded-for": "1.2.3.4, 203.0.113.7" } });
    expect(res.json()).toEqual({ ip: "203.0.113.7" });
    await proxied.close();
  });

  it("requires sign-in configuration in production, set as a pair", async () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(/ADMIN_PASSWORD_HASH/);
    expect(() => loadConfig({ SESSION_SECRET: SECRET })).toThrow(/together/);
    const hash = await hashPassword(PASSWORD);
    expect(loadConfig({ NODE_ENV: "production", ADMIN_PASSWORD_HASH: hash, SESSION_SECRET: SECRET }).ADMIN_PASSWORD_HASH).toBe(hash);
  });
});
