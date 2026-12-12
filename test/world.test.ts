import { describe, expect, it } from "vitest";
import { SyntheticConnector } from "../src/connectors/synthetic.js";
import type { ListOptions, Page } from "../src/connectors/types.js";
import { DIRECTORY_APP, FINANCE_APP, SCALES, World } from "../src/synthetic/world.js";

const params = { seed: 7, now: "2026-12-12T00:00:00.000Z", ...SCALES.small };

async function drain<T>(list: (opts: ListOptions) => Promise<Page<T>>): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await list(cursor === undefined ? {} : { cursor });
    all.push(...page.items);
    if (page.nextCursor === undefined) return all;
    cursor = page.nextCursor;
  }
}

describe("synthetic world", () => {
  it("is deterministic for a seed and differs across seeds", () => {
    const a = new World(params);
    const b = new World(params);
    const c = new World({ ...params, seed: 8 });
    expect(a.humanAccount(5, 123)).toEqual(b.humanAccount(5, 123));
    expect(a.nhi(42)).toEqual(b.nhi(42));
    const sample = (w: World) => Array.from({ length: 200 }, (_, i) => w.person(i).department).join();
    expect(sample(a)).not.toBe(sample(c));
  });

  it("injects anomalies at roughly the configured rates", () => {
    const w = new World(params);
    const people = Array.from({ length: params.people }, (_, i) => w.person(i));
    const departed = people.filter((p) => p.status === "departed").length / params.people;
    expect(departed).toBeGreaterThan(0.025);
    expect(departed).toBeLessThan(0.055);

    // Finance ERP: about 4% of finance people hold both sides of the SoD policy.
    const fin = people
      .map((p) => w.humanAccount(FINANCE_APP, p.index))
      .filter((a) => a?.person?.department === "Finance" && a.person.status === "active");
    const both = fin.filter((a) => {
      const keys = a!.grants.map((g) => g.entitlement);
      return keys.includes("vendor-create") && keys.includes("payment-approve");
    }).length;
    expect(both).toBeGreaterThan(0);
    expect(both / fin.length).toBeLessThan(0.1);

    const nhis = Array.from({ length: params.nhis }, (_, j) => w.nhi(j));
    expect(nhis.filter((n) => n.ownerIndex === undefined).length).toBeGreaterThan(0);
    const byCred = new Map<string, number[]>();
    for (const n of nhis) byCred.set(n.credentialId, [...(byCred.get(n.credentialId) ?? []), n.app]);
    const shared = [...byCred.values()].filter((apps) => apps.length > 1);
    expect(shared.length).toBeGreaterThan(5);
    for (const apps of shared) expect(new Set(apps).size).toBe(1); // a shared token stays in one app
  });

  it("serves the directory with HR attributes and other apps without", async () => {
    const w = new World({ ...params, ...SCALES.tiny });
    const dir = await drain((o) => new SyntheticConnector(w, DIRECTORY_APP, 100).listUsers(o));
    expect(dir).toHaveLength(SCALES.tiny.people); // contractors aren't in the directory
    expect(dir[0]?.person?.department).toBeTruthy();

    const app = new SyntheticConnector(w, 5, 100);
    const users = await drain((o) => app.listUsers(o));
    expect(users.every((u) => u.person === undefined)).toBe(true);
    expect(users.some((u) => u.external)).toBe(true); // contractors

    // every grant references an account and entitlement the app also lists
    const accounts = new Set([...users.map((u) => u.externalId), ...(await drain((o) => app.listNonHumanIdentities(o))).map((n) => n.externalId)]);
    const ents = new Set((await app.listEntitlements({})).items.map((e) => e.externalId));
    const grants = await drain((o) => app.listGrants(o));
    expect(grants.length).toBeGreaterThan(0);
    for (const g of grants) {
      expect(accounts.has(g.accountExternalId)).toBe(true);
      expect(ents.has(g.entitlementExternalId)).toBe(true);
    }
  });
});
