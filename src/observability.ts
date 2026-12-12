import { SpanStatusCode, metrics, trace, type Attributes, type Span } from "@opentelemetry/api";

/**
 * The app's own spans and metrics, on top of what the HTTP, Fastify, MongoDB
 * and Redis instrumentations record (src/telemetry.ts). With no SDK started
 * (tests, scripts, the local demo) these are the OpenTelemetry API's no-ops.
 */
const tracer = trace.getTracer("attest");
const meter = metrics.getMeter("attest");

export const instruments = {
  riskRunSeconds: meter.createHistogram("attest.risk.run.duration", { unit: "s", description: "Whole risk run, all rules" }),
  findings: meter.createCounter("attest.risk.findings", { description: "Findings detected per run, by rule" }),
  campaignSeconds: meter.createHistogram("attest.campaign.generation.duration", { unit: "s", description: "Generating a campaign's review items" }),
  reviewItems: meter.createCounter("attest.campaign.items", { description: "Review items generated, by priority" }),
  decisions: meter.createCounter("attest.review.decisions", { description: "Reviewer decisions, by decision and priority" }),
  signIns: meter.createCounter("attest.auth.sign_ins", { description: "Admin sign-in attempts, by outcome" }),
};

/** Runs `fn` inside a span that records its error, if any, and always ends. */
export async function withSpan<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      span.recordException(err as Error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
      throw err;
    } finally {
      span.end();
    }
  });
}
