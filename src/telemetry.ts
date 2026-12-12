/**
 * OpenTelemetry for the API process. Loaded before the app so the
 * instrumentations can patch modules as they're first imported:
 *
 *   node --import ./dist/telemetry.js dist/server.js
 *
 * Does nothing unless OTEL_EXPORTER_OTLP_ENDPOINT is set. Exporters, sampling
 * and resource attributes follow the standard OTEL_* environment variables;
 * the defaults here are OTLP over HTTP for traces and metrics, so any collector
 * works: the AWS Distro for OpenTelemetry sidecar in the deployment, or a local
 * Jaeger / Grafana stack.
 *
 * What's recorded: a span per HTTP request (Fastify route, hooks and handler),
 * a child span per MongoDB command and Redis call, and the app's own spans and
 * metrics from src/observability.ts (risk run and rules, campaign generation,
 * decisions, sign-ins).
 */
import { register } from "node:module";
import { FastifyOtelInstrumentation } from "@fastify/otel";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { IORedisInstrumentation } from "@opentelemetry/instrumentation-ioredis";
import { MongoDBInstrumentation } from "@opentelemetry/instrumentation-mongodb";
import { NodeSDK } from "@opentelemetry/sdk-node";

let sdk: NodeSDK | undefined;

/** Flushes buffered spans and metrics. The server calls it on shutdown, before exiting. */
export async function shutdownTelemetry(): Promise<void> {
  await sdk?.shutdown().catch(() => {});
}

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT && process.env.OTEL_SDK_DISABLED !== "true") {
  // ESM modules are patched through a loader hook; CommonJS ones (mongodb, ioredis) through require.
  register("@opentelemetry/instrumentation/hook.mjs", import.meta.url);
  process.env.OTEL_SERVICE_NAME ??= "attest-api";
  process.env.OTEL_METRICS_EXPORTER ??= "otlp";

  const quiet = new Set(["/healthz", "/readyz"]);
  sdk = new NodeSDK({
    instrumentations: [
      // Load-balancer health probes every few seconds would drown out real traffic.
      new HttpInstrumentation({ ignoreIncomingRequestHook: (req) => quiet.has((req.url ?? "").split("?")[0]!) }),
      new FastifyOtelInstrumentation({ registerOnInitialization: true, ignorePaths: (r) => quiet.has(r.url.split("?")[0]!) }),
      // Query shapes only: values stay out of traces, since grants and identities are personal data.
      new MongoDBInstrumentation({ enhancedDatabaseReporting: false }),
      new IORedisInstrumentation(),
    ],
  });
  sdk.start();
  // Scripts and scheduled jobs (the nightly risk run) end when their work does: flush before exiting.
  process.once("beforeExit", () => void shutdownTelemetry());
}
