import Fastify, { type FastifyInstance } from "fastify";
import type { Db } from "mongodb";
import { reviewRoutes } from "./api/routes.js";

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
}

/**
 * Builds the HTTP app without starting it, so tests can use `app.inject()`
 * and pass fake dependencies instead of real Mongo/Redis connections.
 */
export function buildApp(opts: AppOptions = {}): FastifyInstance {
  const app = Fastify({ logger: opts.logLevel ? { level: opts.logLevel } : false });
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

  if (opts.db) void app.register(reviewRoutes, { db: opts.db, ...(opts.now ? { now: opts.now } : {}) });

  return app;
}
