import { describe, expect, it } from "vitest";
import { HttpError } from "../src/connectors/http.js";
import { SlackApiError, SlackConnector } from "../src/connectors/slack.js";
import { RateLimitedError, type ListOptions, type Page } from "../src/connectors/types.js";

type Handler = (method: string, q: URLSearchParams) => unknown;

function slack(handler: Handler) {
  const fetchFn = (async (input: URL | RequestInfo) => {
    const url = new URL(String(input));
    const method = url.pathname.replace("/api/", "");
    return Response.json(handler(method, url.searchParams) ?? { ok: false, error: "unknown_method" });
  }) as typeof fetch;
  return new SlackConnector({ token: "xoxb-test", ratePerSec: 1000, fetch: fetchFn });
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

const members = [
  { id: "U1", name: "alice", is_admin: true, profile: { email: "alice@acme.com", real_name: "Alice" } },
  { id: "U2", name: "guest", is_restricted: true, profile: { email: "g@partner.com" } },
  { id: "U3", name: "gone", deleted: true, profile: {} },
  { id: "B1", name: "notetaker", is_bot: true, profile: { bot_id: "BX", api_app_id: "A1", real_name: "AI Notetaker" } },
  { id: "USLACKBOT", name: "slackbot", profile: {} },
];

/** users.list in two pages via Slack cursors. */
const usersList: Handler = (method, q) => {
  if (method !== "users.list") return undefined;
  return q.get("cursor") === "c2"
    ? { ok: true, members: members.slice(3), response_metadata: { next_cursor: "" } }
    : { ok: true, members: members.slice(0, 3), response_metadata: { next_cursor: "c2" } };
};

describe("SlackConnector", () => {
  it("splits humans from bots, skips Slackbot, and pages with cursors", async () => {
    const s = slack(usersList);
    const users = await drain((o) => s.listUsers(o));
    expect(users.map((u) => [u.externalId, u.status, u.raw.role])).toEqual([
      ["U1", "active", "admin"],
      ["U2", "active", "multi_channel_guest"],
      ["U3", "deleted", "member"],
    ]);
    expect(users[0]?.email).toBe("alice@acme.com");

    const bots = await drain((o) => s.listNonHumanIdentities(o));
    expect(bots).toMatchObject([{ externalId: "B1", kind: "bot", displayName: "AI Notetaker" }]);
  });

  it("grants roles (not to deleted users or bots), user groups and private channels", async () => {
    const s = slack((method, q) => {
      if (method === "users.list") return usersList(method, q);
      if (method === "usergroups.list") return { ok: true, usergroups: [{ id: "S1", handle: "finance", name: "Finance", users: ["U1"] }] };
      if (method === "conversations.list") return { ok: true, channels: [{ id: "C1", name: "deals" }, { id: "C2", name: "archived-ish" }] };
      if (method === "conversations.members" && q.get("channel") === "C1")
        return q.get("cursor") === "m2"
          ? { ok: true, members: ["U2"], response_metadata: { next_cursor: "" } }
          : { ok: true, members: ["U1"], response_metadata: { next_cursor: "m2" } };
      if (method === "conversations.members") return { ok: false, error: "channel_not_found" };
      return undefined;
    });
    const grants = (await drain((o) => s.listGrants(o))).map((g) => `${g.accountExternalId}->${g.entitlementExternalId}`);
    expect(grants).toEqual([
      "U1->role:admin",
      "U2->role:multi_channel_guest",
      "U1->usergroup:S1",
      "U1->channel:C1",
      "U2->channel:C1",
    ]);
  });

  it("treats user groups on a free workspace as none", async () => {
    const s = slack((method) => {
      if (method === "usergroups.list") return { ok: false, error: "paid_teams_only" };
      if (method === "conversations.list") return { ok: true, channels: [] };
      return undefined;
    });
    const ents = (await drain((o) => s.listEntitlements(o))).map((e) => e.externalId);
    expect(ents).toContain("role:admin");
    expect(ents.some((e) => e.startsWith("usergroup:"))).toBe(false);
  });

  it("maps ok:false errors: bad token is permanent, ratelimited waits", async () => {
    const bad = slack(() => ({ ok: false, error: "invalid_auth" }));
    const err = await bad.listUsers({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SlackApiError);
    expect((err as HttpError).retryable).toBe(false);

    const limited = slack(() => ({ ok: false, error: "ratelimited" }));
    await expect(limited.listUsers({})).rejects.toBeInstanceOf(RateLimitedError);

    const flaky = slack(() => ({ ok: false, error: "internal_error" }));
    expect(((await flaky.listUsers({}).catch((e: unknown) => e)) as HttpError).retryable).toBe(true);
  });
});
