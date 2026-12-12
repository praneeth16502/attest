import { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { ResourceType } from "../connectors/types.js";

/** One job per (connector, resourceType, page). See ADR-002. */
export interface SyncPageJob {
  syncRunId: string;
  connectorId: string;
  resourceType: ResourceType;
  cursor?: string;
  /** ISO time; set on incremental runs. */
  updatedSince?: string;
}

/**
 * One queue per connector, so a provider's rate limit (which pauses a whole
 * BullMQ queue via `worker.rateLimit`) only pauses that connector's jobs.
 */
export function syncQueueName(connectorId: string): string {
  return `sync-${connectorId}`;
}

/**
 * Deterministic job id: re-enqueueing the same page is a no-op in BullMQ.
 * BullMQ rejects custom ids containing ":", and cursors are opaque strings,
 * so the cursor is base64url-encoded.
 */
export function syncPageJobId(job: SyncPageJob): string {
  const cursor = job.cursor === undefined ? "first" : Buffer.from(job.cursor).toString("base64url");
  return [job.syncRunId, job.resourceType, cursor].join("_");
}

export const SYNC_JOB_ATTEMPTS = 5;

/** Lazily creates one BullMQ queue per connector and enqueues page jobs on it. */
export class SyncQueues {
  private readonly queues = new Map<string, Queue<SyncPageJob>>();

  constructor(private readonly connection: Redis) {}

  get(connectorId: string): Queue<SyncPageJob> {
    let q = this.queues.get(connectorId);
    if (!q) {
      q = new Queue<SyncPageJob>(syncQueueName(connectorId), {
        connection: this.connection,
        defaultJobOptions: {
          attempts: SYNC_JOB_ATTEMPTS,
          backoff: { type: "exponential", delay: 1_000, jitter: 0.5 },
          removeOnComplete: { age: 24 * 3600, count: 10_000 },
          removeOnFail: false, // failed jobs stay as the dead-letter record
        },
      });
      this.queues.set(connectorId, q);
    }
    return q;
  }

  async enqueue(job: SyncPageJob): Promise<void> {
    await this.get(job.connectorId).add(job.resourceType, job, { jobId: syncPageJobId(job) });
  }

  async close(): Promise<void> {
    await Promise.all([...this.queues.values()].map((q) => q.close()));
  }
}
