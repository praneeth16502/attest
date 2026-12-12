import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";

describe("health endpoints", () => {
  it("/healthz is ok without touching dependencies", async () => {
    const app = buildApp({
      checks: [{ name: "mongo", ping: () => Promise.reject(new Error("down")) }],
    });
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
  });

  it("/readyz is 200 when every check passes", async () => {
    const app = buildApp({
      checks: [
        { name: "mongo", ping: async () => {} },
        { name: "redis", ping: async () => {} },
      ],
    });
    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("ready");
  });

  it("/readyz is 503 and names the failing dependency", async () => {
    const app = buildApp({
      checks: [
        { name: "mongo", ping: async () => {} },
        { name: "redis", ping: () => Promise.reject(new Error("ECONNREFUSED")) },
      ],
    });
    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(503);
    expect(res.json().checks).toContainEqual({ name: "redis", ok: false, error: "ECONNREFUSED" });
  });
});
