import { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { ResourceType } from "../connectors/types.js";

export const SYNC_QUEUE = "sync";

/** One job per (connector, resourceType, page). See ADR-002 (Days 3–5). */
export interface SyncPageJob {
  syncRunId: string;
  connectorId: string;
  resourceType: ResourceType;
  cursor?: string;
  updatedSince?: string;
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

export function createSyncQueue(connection: Redis): Queue<SyncPageJob> {
  return new Queue<SyncPageJob>(SYNC_QUEUE, {
    connection,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: "exponential", delay: 1_000 },
      removeOnComplete: { age: 24 * 3600, count: 10_000 },
      removeOnFail: false, // failed jobs stay as the dead-letter record
    },
  });
}
