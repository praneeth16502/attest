export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Client-side token bucket: smooths requests to one API so a sync doesn't
 * burst into the provider's secondary rate limits. It complements, not
 * replaces, honouring the provider's own 429 / Retry-After answers.
 *
 * Scope is one process. With several workers, each gets `ratePerSec / workers`,
 * or the bucket moves to Redis (see ADR-002).
 */
export class TokenBucket {
  private tokens: number;
  private last: number;
  /** Serialises waiters so they are served in order. */
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly ratePerSec: number,
    private readonly capacity: number,
    private readonly clock: Clock = realClock,
  ) {
    if (ratePerSec <= 0 || capacity < 1) throw new Error("ratePerSec must be > 0 and capacity >= 1");
    this.tokens = capacity;
    this.last = clock.now();
  }

  /** Resolves once a token is available, and takes it. */
  acquire(): Promise<void> {
    const turn = this.queue.then(() => this.take());
    this.queue = turn.catch(() => {});
    return turn;
  }

  private refill(): void {
    const now = this.clock.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.last) / 1000) * this.ratePerSec);
    this.last = now;
  }

  private async take(): Promise<void> {
    this.refill();
    if (this.tokens < 1) {
      await this.clock.sleep(Math.ceil(((1 - this.tokens) / this.ratePerSec) * 1000));
      this.refill();
    }
    this.tokens -= 1;
  }
}
