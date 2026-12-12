import { TokenBucket } from "../sync/tokenBucket.js";
import { HttpClient, HttpError } from "./http.js";
import { Stages, type Fetcher } from "./stages.js";
import {
  RateLimitedError,
  type Connector,
  type ConnectorCapabilities,
  type ListOptions,
  type Page,
  type SourceEntitlement,
  type SourceGrant,
  type SourceNonHumanIdentity,
  type SourceUser,
} from "./types.js";

/**
 * Slack workspace connector (Web API, bot token).
 * Scopes: users:read, users:read.email, usergroups:read, groups:read.
 *
 * What it maps:
 * - users: humans, including guests (`raw.guest`); email links them to Workspace identities
 * - non-human identities: bot and app users, as `bot`s
 * - entitlements: workspace roles, user groups, private channels the bot can see
 * - grants: each user's role, user-group membership, private-channel membership
 *
 * What a non-Enterprise workspace doesn't give us: last login (team.accessLogs
 * needs a paid plan), which apps are installed and with what scopes (admin.apps.*
 * needs Enterprise Grid), bot owners, and private channels the bot isn't in.
 * User groups need a paid plan; on free workspaces that stage is empty.
 */

interface SlackMember {
  id: string;
  name: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_app_user?: boolean;
  is_admin?: boolean;
  is_owner?: boolean;
  is_primary_owner?: boolean;
  is_restricted?: boolean;
  is_ultra_restricted?: boolean;
  profile?: { email?: string; real_name?: string; bot_id?: string; api_app_id?: string };
}
interface SlackUserGroup {
  id: string;
  handle: string;
  name: string;
  users?: string[];
}
interface SlackChannel {
  id: string;
  name: string;
  num_members?: number;
}
interface SlackResponse {
  ok: boolean;
  error?: string;
  response_metadata?: { next_cursor?: string };
  [field: string]: unknown;
}

/** Slack answers most errors with HTTP 200 and `ok: false`; map them onto HTTP semantics. */
export class SlackApiError extends HttpError {
  constructor(
    readonly code: string,
    method: string,
  ) {
    super(SlackApiError.statusFor(code), method, code);
    this.name = "SlackApiError";
  }

  static statusFor(code: string): number {
    if (["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired"].includes(code)) return 401;
    if (["missing_scope", "not_allowed_token_type", "paid_teams_only", "team_access_not_granted"].includes(code)) return 403;
    if (["channel_not_found", "user_not_found"].includes(code)) return 404;
    if (["internal_error", "fatal_error", "service_unavailable", "request_timeout"].includes(code)) return 500;
    return 400;
  }
}

const SLACKBOT = "USLACKBOT";

type Role = "primary_owner" | "owner" | "admin" | "member" | "multi_channel_guest" | "single_channel_guest";
const ROLES: { role: Role; name: string; risk: SourceEntitlement["riskLevel"]; sensitive: boolean }[] = [
  { role: "primary_owner", name: "Primary owner", risk: "critical", sensitive: true },
  { role: "owner", name: "Workspace owner", risk: "critical", sensitive: true },
  { role: "admin", name: "Workspace admin", risk: "high", sensitive: true },
  { role: "member", name: "Member", risk: "low", sensitive: false },
  { role: "multi_channel_guest", name: "Multi-channel guest", risk: "medium", sensitive: false },
  { role: "single_channel_guest", name: "Single-channel guest", risk: "low", sensitive: false },
];

export function slackRole(m: SlackMember): Role {
  if (m.is_primary_owner) return "primary_owner";
  if (m.is_owner) return "owner";
  if (m.is_admin) return "admin";
  if (m.is_ultra_restricted) return "single_channel_guest";
  if (m.is_restricted) return "multi_channel_guest";
  return "member";
}

const isBot = (m: SlackMember) => Boolean(m.is_bot || m.is_app_user);

export interface SlackConnectorOptions {
  token: string;
  baseUrl?: string;
  /** Slack's Tier 2 methods allow ~20 calls/min. */
  ratePerSec?: number;
  fetch?: typeof fetch;
}

export class SlackConnector implements Connector {
  readonly type = "slack" as const;
  readonly capabilities: ConnectorCapabilities = {
    incremental: false,
    lastLogin: false,
    grantLastUsed: false,
    nonHumanIdentities: true,
  };

  private readonly http: HttpClient;
  private readonly stages = new Stages();

  constructor(opts: SlackConnectorOptions) {
    const rate = opts.ratePerSec ?? 0.33;
    this.http = new HttpClient({
      baseUrl: opts.baseUrl ?? "https://slack.com/api/",
      headers: { authorization: `Bearer ${opts.token}`, "user-agent": "attest-sync" },
      bucket: new TokenBucket(rate, 3),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
  }

  private async call(method: string, query: Record<string, string | number>): Promise<SlackResponse> {
    const { data } = await this.http.get<SlackResponse>(method, query);
    if (!data.ok) {
      const code = data.error ?? "unknown_error";
      if (code === "ratelimited") throw new RateLimitedError(30_000);
      throw new SlackApiError(code, method);
    }
    return data;
  }

  /** Slack cursor pagination: `cursor` in, `response_metadata.next_cursor` out ("" = done). */
  private list<R>(method: string, field: string, query: Record<string, string> = {}): Fetcher<R> {
    return async (token) => {
      const data = await this.call(method, { ...query, limit: 200, ...(token !== undefined ? { cursor: token } : {}) });
      const next = data.response_metadata?.next_cursor;
      return { rows: (data[field] as R[] | undefined) ?? [], ...(next ? { next } : {}) };
    };
  }

  private members(): Fetcher<SlackMember> {
    return this.list<SlackMember>("users.list", "members");
  }

  private privateChannels(): Fetcher<SlackChannel> {
    return this.list<SlackChannel>("conversations.list", "channels", { types: "private_channel", exclude_archived: "true" });
  }

  /** User groups come in one unpaginated call, and need a paid plan: free workspaces get none. */
  private userGroups(): Fetcher<SlackUserGroup> {
    return async () => {
      try {
        const data = await this.call("usergroups.list", { include_users: "true" });
        return { rows: (data.usergroups as SlackUserGroup[] | undefined) ?? [] };
      } catch (err) {
        if (err instanceof SlackApiError && err.code === "paid_teams_only") return { rows: [] };
        throw err;
      }
    };
  }

  // ------------------------------------------------------------- resources

  listUsers(opts: ListOptions): Promise<Page<SourceUser>> {
    return this.stages.run(
      [
        this.stages.flat(this.members(), (m): SourceUser[] => {
          if (m.id === SLACKBOT || isBot(m)) return [];
          const role = slackRole(m);
          return [
            {
              externalId: m.id,
              username: m.name,
              ...(m.profile?.email ? { email: m.profile.email } : {}),
              ...(m.profile?.real_name ? { displayName: m.profile.real_name } : {}),
              status: m.deleted ? "deleted" : "active",
              ...(role.endsWith("_guest") ? { external: true } : {}),
              raw: { role, guest: role.endsWith("_guest") },
            },
          ];
        }),
      ],
      opts.cursor,
    );
  }

  listNonHumanIdentities(opts: ListOptions): Promise<Page<SourceNonHumanIdentity>> {
    return this.stages.run(
      [
        this.stages.flat(this.members(), (m): SourceNonHumanIdentity[] =>
          m.id !== SLACKBOT && isBot(m)
            ? [
                {
                  externalId: m.id,
                  username: m.name,
                  displayName: m.profile?.real_name ?? m.name,
                  kind: "bot",
                  status: m.deleted ? "deleted" : "active",
                  raw: { botId: m.profile?.bot_id, appId: m.profile?.api_app_id },
                },
              ]
            : [],
        ),
      ],
      opts.cursor,
    );
  }

  listEntitlements(opts: ListOptions): Promise<Page<SourceEntitlement>> {
    return this.stages.run<SourceEntitlement>(
      [
        Stages.fixed(
          ROLES.map((r) => ({
            externalId: `role:${r.role}`,
            name: r.name,
            type: "role" as const,
            ...(r.risk ? { riskLevel: r.risk } : {}),
            sensitive: r.sensitive,
            raw: {},
          })),
        ),
        this.stages.flat(this.userGroups(), (g) => [
          { externalId: `usergroup:${g.id}`, name: `@${g.handle}`, type: "group", riskLevel: "low", raw: { name: g.name } },
        ]),
        this.stages.flat(this.privateChannels(), (c) => [
          {
            externalId: `channel:${c.id}`,
            name: `#${c.name} (private)`,
            type: "group",
            riskLevel: "medium",
            sensitive: true,
            raw: { members: c.num_members },
          },
        ]),
      ],
      opts.cursor,
    );
  }

  listGrants(opts: ListOptions): Promise<Page<SourceGrant>> {
    return this.stages.run<SourceGrant>(
      [
        this.stages.flat(this.members(), (m): SourceGrant[] =>
          m.id === SLACKBOT || isBot(m) || m.deleted
            ? []
            : [{ accountExternalId: m.id, entitlementExternalId: `role:${slackRole(m)}`, source: "direct" }],
        ),
        this.stages.flat(this.userGroups(), (g) =>
          (g.users ?? []).map((id) => ({ accountExternalId: id, entitlementExternalId: `usergroup:${g.id}`, source: "direct" as const })),
        ),
        this.stages.nested(
          "privateChannels",
          this.privateChannels(),
          (c) => this.list<string>("conversations.members", "members", { channel: c.id }),
          (c, id) => [{ accountExternalId: id, entitlementExternalId: `channel:${c.id}`, source: "direct" }],
          { isGone: (err) => err instanceof SlackApiError && err.status === 404 },
        ),
      ],
      opts.cursor,
    );
  }
}
