import { describe, expect, it } from "vitest";
import { sourceHash, stableStringify } from "../src/sync/hash.js";
import { TokenBucket, type Clock } from "../src/sync/tokenBucket.js";

describe("sourceHash", () => {
  it("ignores key order and undefined fields", () => {
    expect(sourceHash({ a: 1, b: { c: 2, d: 3 } })).toBe(sourceHash({ b: { d: 3, c: 2 }, a: 1, e: undefined }));
  });

  it("changes when content changes, and handles dates", () => {
    const d = new Date("2026-01-01T00:00:00Z");
    expect(stableStringify({ at: d })).toBe('{"at":"2026-01-01T00:00:00.000Z"}');
    expect(sourceHash({ status: "active" })).not.toBe(sourceHash({ status: "suspended" }));
  });
});

/** Fake clock: sleeping advances time instantly and is recorded. */
function fakeClock(): Clock & { slept: number[] } {
  let t = 0;
  const slept: number[] = [];
  return {
    slept,
    now: () => t,
    sleep: async (ms) => {
      slept.push(ms);
      t += ms;
    },
  };
}

describe("TokenBucket", () => {
  it("allows a burst up to capacity, then paces at the rate", async () => {
    const clock = fakeClock();
    const bucket = new TokenBucket(2, 3, clock); // 2/s, burst of 3
    for (let i = 0; i < 3; i++) await bucket.acquire();
    expect(clock.slept).toEqual([]);

    await bucket.acquire();
    await bucket.acquire();
    expect(clock.slept).toEqual([500, 500]);
    expect(clock.now()).toBe(1000);
  });

  it("serves concurrent callers in order without overspending", async () => {
    const clock = fakeClock();
    const bucket = new TokenBucket(10, 1, clock);
    const order: number[] = [];
    await Promise.all([0, 1, 2, 3].map((n) => bucket.acquire().then(() => order.push(n))));
    expect(order).toEqual([0, 1, 2, 3]);
    expect(clock.now()).toBe(300); // first is free, then 100 ms each
  });
});
