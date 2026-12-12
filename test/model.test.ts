import { describe, expect, it } from "vitest";
import { C } from "../src/db/collections.js";
import { INDEXES } from "../src/db/indexes.js";
import { syncPageJobId } from "../src/queue/index.js";
import { loadConfig } from "../src/config.js";

describe("index definitions", () => {
  it("covers the hot paths named in ADR-001", () => {
    const keys = INDEXES.map((i) => `${i.collection}:${JSON.stringify(i.key)}`);
    expect(keys).toContain(`${C.grants}:{"identityId":1,"appId":1}`);
    expect(keys).toContain(`${C.grants}:{"entitlementId":1}`);
    expect(keys).toContain(`${C.grants}:{"lastUsedAt":1}`);
    expect(keys.some((k) => k.startsWith(`${C.reviewItems}:{"campaignId":1,"reviewerId":1,"status":1`))).toBe(true);
  });

  it("has unique names per collection and a reason for every index", () => {
    const seen = new Set<string>();
    for (const idx of INDEXES) {
      const id = `${idx.collection}.${idx.options.name}`;
      expect(seen.has(id), `duplicate index ${id}`).toBe(false);
      seen.add(id);
      expect(idx.why.length).toBeGreaterThan(10);
    }
  });
});

describe("sync job ids", () => {
  it("are deterministic and contain no ':'", () => {
    const job = { syncRunId: "r1", connectorId: "c1", resourceType: "grants" as const, cursor: "page:2/abc" };
    expect(syncPageJobId(job)).toBe(syncPageJobId({ ...job }));
    expect(syncPageJobId(job)).not.toContain(":");
    const { cursor: _cursor, ...firstPage } = job;
    expect(syncPageJobId(firstPage)).toBe("r1_grants_first");
  });
});

describe("config", () => {
  it("applies defaults and rejects bad values", () => {
    expect(loadConfig({}).PORT).toBe(3000);
    expect(() => loadConfig({ PORT: "abc" })).toThrow(/PORT/);
  });
});
