import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { GoogleAuth } from "../src/connectors/googleAuth.js";
import { GoogleWorkspaceConnector, oauthScopeRisk } from "../src/connectors/googleWorkspace.js";
import { RateLimitedError, type ListOptions, type Page } from "../src/connectors/types.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const key = {
  client_email: "attest@proj.iam.gserviceaccount.com",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  token_uri: "https://oauth2.example/token",
};

type Handler = (url: URL) => { status?: number; body: unknown } | undefined;

/** Fake Google: answers the token exchange, then routes API calls to `handler`. */
function fakeGoogle(handler: Handler) {
  const calls: string[] = [];
  let tokenExchanges = 0;
  const fetchFn = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.href === key.token_uri) {
      tokenExchanges++;
      const assertion = new URLSearchParams(String(init?.body)).get("assertion")!;
      const [h, c, sig] = assertion.split(".");
      const valid = createVerify("RSA-SHA256").update(`${h}.${c}`).verify(publicKey, Buffer.from(sig!, "base64url"));
      if (!valid) return new Response("bad signature", { status: 400 });
      return Response.json({ access_token: "at-1", expires_in: 3600 });
    }
    calls.push(`${url.pathname}${url.search}`);
    const res = handler(url) ?? { status: 404, body: { error: { message: "Not Found" } } };
    return new Response(JSON.stringify(res.body), { status: res.status ?? 200 });
  }) as typeof fetch;
  return { fetchFn, calls, exchanges: () => tokenExchanges };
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

const alice = {
  id: "111",
  primaryEmail: "alice@acme.com",
  name: { fullName: "Alice A" },
  suspended: false,
  creationTime: "2024-01-01T00:00:00.000Z",
  lastLoginTime: "2026-12-01T09:00:00.000Z",
  organizations: [{ department: "Finance", primary: true }],
  relations: [{ type: "manager", value: "bob@acme.com" }],
};
const bob = {
  id: "222",
  primaryEmail: "bob@acme.com",
  suspended: true,
  lastLoginTime: "1970-01-01T00:00:00.000Z",
};

function gws(handler: Handler) {
  const fake = fakeGoogle(handler);
  const connector = new GoogleWorkspaceConnector({ key, adminEmail: "admin@acme.com", ratePerSec: 1000, fetch: fake.fetchFn });
  return { connector, ...fake };
}

describe("GoogleAuth", () => {
  it("signs a verifiable JWT for the delegated admin, and caches the token", async () => {
    const fake = fakeGoogle(() => undefined);
    const auth = new GoogleAuth({ key, subject: "admin@acme.com", scopes: ["s1", "s2"], fetch: fake.fetchFn });
    const claims = JSON.parse(Buffer.from(auth.assertion().split(".")[1]!, "base64url").toString());
    expect(claims).toMatchObject({ iss: key.client_email, sub: "admin@acme.com", scope: "s1 s2", aud: key.token_uri });

    await Promise.all([auth.accessToken(), auth.accessToken()]);
    expect(await auth.accessToken()).toBe("at-1");
    expect(fake.exchanges()).toBe(1); // concurrent callers shared one exchange
  });
});

describe("GoogleWorkspaceConnector", () => {
  it("maps users with HR attributes, paging with pageToken", async () => {
    const { connector } = gws((url) => {
      if (url.pathname !== "/admin/directory/v1/users") return undefined;
      return url.searchParams.get("pageToken") === "p2"
        ? { body: { users: [bob] } }
        : { body: { users: [alice], nextPageToken: "p2" } };
    });
    const [a, b] = await drain((o) => connector.listUsers(o));
    expect(a).toMatchObject({
      externalId: "111",
      email: "alice@acme.com",
      displayName: "Alice A",
      status: "active",
      lastLoginAt: new Date("2026-12-01T09:00:00.000Z"),
      person: { department: "Finance", managerEmail: "bob@acme.com", status: "active" },
    });
    // suspended in Workspace = suspended person; the epoch means "never logged in"
    expect(b).toMatchObject({ status: "suspended", person: { status: "suspended" } });
    expect(b?.lastLoginAt).toBeUndefined();
  });

  it("finds OAuth apps users authorised and grants both sides", async () => {
    const tokens: Record<string, unknown[]> = {
      "111": [{ clientId: "c-ai", displayText: "AI Notetaker", scopes: ["https://www.googleapis.com/auth/drive", "openid"] }],
      "222": [{ clientId: "c-ai", displayText: "AI Notetaker", scopes: ["openid"] }],
    };
    const { connector } = gws((url) => {
      if (url.pathname === "/admin/directory/v1/users") return { body: { users: [alice, bob] } };
      const m = url.pathname.match(/^\/admin\/directory\/v1\/users\/(\d+)\/tokens$/);
      if (m) return { body: { items: tokens[m[1]!] } };
      if (url.pathname.endsWith("/roleassignments"))
        return {
          body: {
            items: [
              { roleId: "9", assignedTo: "111", assigneeType: "user" },
              { roleId: "9", assignedTo: "g1", assigneeType: "group" },
            ],
          },
        };
      if (url.pathname === "/admin/directory/v1/groups") return { body: { groups: [{ id: "g1", email: "fin@acme.com", name: "Fin" }] } };
      if (url.pathname === "/admin/directory/v1/groups/g1/members")
        return { body: { members: [{ id: "111", role: "MEMBER", type: "USER" }, { id: "g2", role: "MEMBER", type: "GROUP" }] } };
      return undefined;
    });

    const nhis = await drain((o) => connector.listNonHumanIdentities(o));
    expect(nhis.map((n) => [n.externalId, n.kind])).toEqual([
      ["oauth:c-ai", "service"],
      ["oauth:c-ai", "service"], // seen under both users; the writer dedupes
    ]);

    const grants = (await drain((o) => connector.listGrants(o))).map((g) => `${g.accountExternalId}->${g.entitlementExternalId}`);
    expect(grants).toEqual([
      "111->role:9", // group-assigned role skipped
      "111->group:g1", // nested group skipped
      "111->oauth-client:c-ai",
      "oauth:c-ai->oauth-scope:https://www.googleapis.com/auth/drive",
      "oauth:c-ai->oauth-scope:openid",
      "222->oauth-client:c-ai",
      "oauth:c-ai->oauth-scope:openid",
    ]);
  });

  it("treats Google's 403 rateLimitExceeded as a rate limit, not a permission error", async () => {
    const { connector } = gws(() => ({
      status: 403,
      body: { error: { errors: [{ reason: "userRateLimitExceeded" }] } },
    }));
    await expect(connector.listUsers({})).rejects.toBeInstanceOf(RateLimitedError);
  });

  it("rates OAuth scopes", () => {
    expect(oauthScopeRisk("https://mail.google.com/").riskLevel).toBe("critical");
    expect(oauthScopeRisk("https://www.googleapis.com/auth/drive").riskLevel).toBe("critical");
    expect(oauthScopeRisk("https://www.googleapis.com/auth/drive.readonly").riskLevel).toBe("medium");
    expect(oauthScopeRisk("openid").riskLevel).toBe("low");
    expect(oauthScopeRisk("https://www.googleapis.com/auth/calendar").riskLevel).toBe("high");
  });
});
