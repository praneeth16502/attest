import Fastify, { type FastifyInstance } from "fastify";
import type { Db } from "mongodb";
import { reviewRoutes } from "./api/routes.js";
import { registerAuth, type AuthOptions } from "./auth.js";

/** A dependency the readiness probe checks, e.g. Mongo or Redis. */
export interface HealthCheck {
  name: string;
  ping(): Promise<void>;
}

export interface AppOptions {
  logLevel?: string;
  checks?: HealthCheck[];
  /** With a database, the review API is mounted too. */
  db?: Db;
  now?: () => Date;
  /** Serve the built dashboard from this folder (the demo does; production would use a CDN). */
  webRoot?: string;
  /** Admin sign-in. Without it the API is open: tests and the local demo. Production config requires it. */
  auth?: AuthOptions;
  /** Proxies in front (see TRUST_PROXY_HOPS): sign-in attempts are limited per real client address. */
  trustProxyHops?: number;
}

/**
 * Builds the HTTP app without starting it, so tests can use `app.inject()`
 * and pass fake dependencies instead of real Mongo/Redis connections.
 */
export function buildApp(opts: AppOptions = {}): FastifyInstance {
  const hops = opts.trustProxyHops ?? 0;
  const app = Fastify({
    logger: opts.logLevel ? { level: opts.logLevel } : false,
    // Trust the nearest `hops` addresses (the socket peer, then X-Forwarded-For from the right).
    // A bare hop count is refused by Fastify because it can't vouch for the peer; here the network
    // does: the security group admits only CloudFront (infra/lib/attest-stack.ts).
    trustProxy: hops > 0 ? (_addr: string, i: number) => i < hops : false,
  });
  const checks = opts.checks ?? [];

  // Liveness: the process is up. Never touches dependencies.
  app.get("/healthz", async () => ({ status: "ok" }));

  // Readiness: every dependency answers. Used by the load balancer / ECS.
  app.get("/readyz", async (_req, reply) => {
    const results = await Promise.all(
      checks.map(async (c) => {
        try {
          await c.ping();
          return { name: c.name, ok: true as const };
        } catch (err) {
          return { name: c.name, ok: false as const, error: (err as Error).message };
        }
      }),
    );
    const ready = results.every((r) => r.ok);
    return reply.code(ready ? 200 : 503).send({ status: ready ? "ready" : "not_ready", checks: results });
  });

  if (opts.auth) registerAuth(app, opts.auth);
  if (opts.db) void app.register(reviewRoutes, { prefix: "/api", db: opts.db, ...(opts.now ? { now: opts.now } : {}) });
  if (opts.webRoot) {
    const root = opts.webRoot;
    void app.register(async (web) => {
      await web.register((await import("@fastify/static")).default, { root, wildcard: false });
      // Client-side routes fall back to the app shell.
      web.setNotFoundHandler((req, reply) => (req.url.startsWith("/api/") ? reply.code(404).send({ error: "not_found" }) : reply.sendFile("index.html")));
    });
  }

  return app;
}
