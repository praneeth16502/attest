import { syncPageJobId, type SyncPageJob } from "../queue/index.js";
import type { SyncEngine } from "./engine.js";

/**
 * A queue without Redis, for seeding and benchmarks: same engine, same page
 * jobs, same dedupe-by-job-id, run by N concurrent loops in this process.
 * Production uses BullMQ (src/sync/worker.ts); this trades durability for speed.
 */
export class InProcessQueue {
  private readonly jobs: SyncPageJob[] = [];
  private readonly seen = new Set<string>();
  private active = 0;

  constructor(
    private readonly concurrency = 4,
    private readonly attempts = 3,
  ) {}

  readonly enqueue = async (job: SyncPageJob): Promise<void> => {
    const id = syncPageJobId(job);
    if (this.seen.has(id)) return;
    this.seen.add(id);
    this.jobs.push(job);
  };

  get pending(): number {
    return this.jobs.length + this.active;
  }

  /** Runs jobs until none are queued or running. */
  async drain(engine: SyncEngine): Promise<void> {
    const loop = async () => {
      for (;;) {
        const job = this.jobs.shift();
        if (!job) {
          if (this.active === 0) return;
          await new Promise((r) => setTimeout(r, 2));
          continue;
        }
        this.active++;
        try {
          await this.runWithRetries(engine, job);
        } finally {
          this.active--;
        }
      }
    };
    await Promise.all(Array.from({ length: this.concurrency }, loop));
  }

  private async runWithRetries(engine: SyncEngine, job: SyncPageJob): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await engine.processPage(job);
        return;
      } catch (err) {
        if (attempt >= this.attempts) {
          await engine.pageFailed(job, (err as Error).message);
          return;
        }
        await new Promise((r) => setTimeout(r, 50 * 2 ** attempt));
      }
    }
  }
}
