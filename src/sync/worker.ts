import { RateLimitError, UnrecoverableError, Worker, type Job } from "bullmq";
import type { Redis } from "ioredis";
import { HttpError } from "../connectors/http.js";
import { RateLimitedError } from "../connectors/types.js";
import { SYNC_JOB_ATTEMPTS, syncQueueName, type SyncPageJob } from "../queue/index.js";
import type { SyncEngine } from "./engine.js";

export interface SyncWorkerOptions {
  connection: Redis;
  engine: SyncEngine;
  connectorId: string;
  concurrency?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/**
 * Processes one connector's page jobs. Error policy:
 * - provider rate limit → pause this connector's queue for Retry-After; the job
 *   goes back to waiting without using up an attempt
 * - 4xx (bad token, no access) → fail now; retrying won't help
 * - anything else → retry with exponential backoff + jitter; after the last
 *   attempt the job stays in the failed set (dead letter) and the run is marked partial
 */
export function startSyncWorker(opts: SyncWorkerOptions): Worker<SyncPageJob> {
  const log = opts.log ?? (() => {});
  const worker: Worker<SyncPageJob> = new Worker<SyncPageJob>(
    syncQueueName(opts.connectorId),
    async (job: Job<SyncPageJob>) => {
      try {
        await opts.engine.processPage(job.data);
      } catch (err) {
        if (err instanceof RateLimitedError) {
          log("rate limited", { connectorId: opts.connectorId, retryAfterMs: err.retryAfterMs });
          await worker.rateLimit(err.retryAfterMs);
          throw new RateLimitError();
        }
        if (err instanceof HttpError && !err.retryable) throw new UnrecoverableError(err.message);
        throw err;
      }
    },
    {
      connection: opts.connection,
      concurrency: opts.concurrency ?? 2,
      // A limiter must be configured for worker.rateLimit() to pause the queue;
      // this one is loose on purpose: real pacing is the connector's token bucket.
      limiter: { max: 100, duration: 1000 },
    },
  );

  worker.on("failed", (job, err) => {
    if (!job) return;
    const final = err instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts ?? SYNC_JOB_ATTEMPTS);
    if (!final) return;
    log("page failed permanently", { jobId: job.id, error: err.message });
    opts.engine.pageFailed(job.data, err.message).catch((e: unknown) => log("could not record failure", { error: String(e) }));
  });

  return worker;
}
