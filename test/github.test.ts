import { describe, expect, it } from "vitest";
import { GitHubConnector } from "../src/connectors/github.js";
import { HttpError } from "../src/connectors/http.js";
import { RateLimitedError, type ListOptions, type Page } from "../src/connectors/types.js";

type Route = { body: unknown; status?: number; headers?: Record<string, string> };

/**
 * Fake GitHub: routes are keyed by "path?page=N" (page 1 also matches the bare path),
 * and any route except the last page of a list gets a Link rel="next" header.
 */
function fakeGitHub(lists: Record<string, unknown[][]>, overrides: Record<string, Route> = {}) {
  const calls: string[] = [];
  const fetchFn = (async (input: URL | RequestInfo) => {
    const url = new URL(String(input));
    const page = Number(url.searchParams.get("page") ?? "1");
    const key = `${url.pathname}?page=${page}`;
    calls.push(`${url.pathname}${url.search}`);
    const o = overrides[key] ?? overrides[url.pathname];
    if (o) {
      return new Response(JSON.stringify(o.body), { status: o.status ?? 200, headers: o.headers ?? {} });
    }
    const pages = lists[url.pathname];
    if (!pages) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    const body = pages[page - 1] ?? [];
    const headers: Record<string, string> = {};
    if (page < pages.length) headers.link = `<${url.origin}${url.pathname}?page=${page + 1}>; rel="next"`;
    return new Response(JSON.stringify(body), { status: 200, headers });
  }) as typeof fetch;
  return { fetchFn, calls };
}

async function drain<T>(list: (opts: ListOptions) => Promise<Page<T>>): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 100; guard++) {
    const page = await list(cursor === undefined ? {} : { cursor });
    all.push(...page.items);
    if (page.nextCursor === undefined) return all;
    cursor = page.nextCursor;
  }
  throw new Error("pagination did not terminate");
}

const ORG = "/orgs/acme";
const alice = { id: 1, login: "alice", type: "User", site_admin: false };
const bob = { id: 2, login: "bob", type: "User", site_admin: false };
const carol = { id: 3, login: "carol", type: "User", site_admin: false };
const installation = {
  id: 77,
  app_id: 9,
  app_slug: "deploy-bot",
  target_type: "Organization",
  repository_selection: "all",
  permissions: { contents: "write", metadata: "read" },
  created_at: "2026-01-02T00:00:00Z",
  suspended_at: null,
};

function connector(lists: Record<string, unknown[][]>, overrides: Record<string, Route> = {}) {
  const fake = fakeGitHub(lists, overrides);
  return {
    gh: new GitHubConnector({ org: "acme", token: "t", ratePerSec: 1000, fetch: fake.fetchFn }),
    calls: fake.calls,
  };
}

describe("GitHubConnector", () => {
  it("lists members across pages, then outside collaborators", async () => {
    const { gh } = connector({
      [`${ORG}/members`]: [[alice], [bob]],
      [`${ORG}/outside_collaborators`]: [[carol]],
    });
    const users = await drain((o) => gh.listUsers(o));
    expect(users.map((u) => [u.username, u.raw.outside])).toEqual([
      ["alice", false],
      ["bob", false],
      ["carol", true],
    ]);
  });

  it("maps App installations to bot identities with their permissions", async () => {
    const { gh } = connector({}, { [`${ORG}/installations`]: { body: { total_count: 1, installations: [installation] } } });
    const [nhi] = await drain((o) => gh.listNonHumanIdentities(o));
    expect(nhi).toMatchObject({ externalId: "app:77", kind: "bot", status: "active", username: "deploy-bot" });
    expect(nhi?.raw.repositorySelection).toBe("all");
  });

  it("emits org roles, teams, five roles per repo and App scopes as entitlements", async () => {
    const { gh } = connector(
      {
        [`${ORG}/teams`]: [[{ id: 5, slug: "platform", name: "Platform", privacy: "closed" }]],
        [`${ORG}/repos`]: [[{ id: 8, name: "api", private: true, archived: false }]],
      },
      { [`${ORG}/installations`]: { body: { total_count: 1, installations: [installation] } } },
    );
    const ids = (await drain((o) => gh.listEntitlements(o))).map((e) => e.externalId);
    expect(ids).toEqual([
      "org:admin",
      "org:member",
      "team:platform",
      "repo:api:admin",
      "repo:api:maintain",
      "repo:api:write",
      "repo:api:triage",
      "repo:api:read",
      "app-perm:contents:write",
      "app-perm:metadata:read",
    ]);
  });

  it("walks nested lists (teams → members, repos → collaborators) across inner and outer pages", async () => {
    const { gh, calls } = connector(
      {
        [`${ORG}/teams`]: [[{ id: 5, slug: "a", name: "A", privacy: "closed" }, { id: 6, slug: "b", name: "B", privacy: "closed" }]],
        [`${ORG}/teams/a/members`]: [[alice], [bob]],
        [`${ORG}/teams/b/members`]: [[carol]],
        [`${ORG}/repos`]: [[{ id: 8, name: "api", private: true, archived: false }], [{ id: 9, name: "web", private: false, archived: false }]],
        "/repos/acme/api/collaborators": [[{ ...alice, role_name: "admin" }]],
        // web's collaborators 404: repo deleted mid-sync, treated as empty
      },
      {
        [`${ORG}/members`]: { body: [] },
        [`${ORG}/installations`]: { body: { total_count: 0, installations: [] } },
      },
    );
    const grants = await drain((o) => gh.listGrants(o));
    expect(grants.map((g) => `${g.accountExternalId}->${g.entitlementExternalId}`)).toEqual([
      "1->team:a",
      "2->team:a",
      "3->team:b",
      "1->repo:api:admin",
    ]);
    // the teams page was fetched once and reused for both teams' member calls
    expect(calls.filter((c) => c.startsWith(`${ORG}/teams?`))).toHaveLength(1);
  });

  it("turns GitHub's rate-limit answer into RateLimitedError with the wait", async () => {
    const { gh } = connector({}, { [`${ORG}/members`]: { status: 403, body: {}, headers: { "retry-after": "30" } } });
    await expect(gh.listUsers({})).rejects.toMatchObject({ name: "RateLimitedError", retryAfterMs: 30_000 });
    await expect(gh.listUsers({})).rejects.toBeInstanceOf(RateLimitedError);
  });

  it("surfaces a bad token as a non-retryable HttpError", async () => {
    const { gh } = connector({}, { [`${ORG}/members`]: { status: 401, body: { message: "Bad credentials" } } });
    const err = await gh.listUsers({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).retryable).toBe(false);
  });
});
