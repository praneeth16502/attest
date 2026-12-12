import { TokenBucket } from "../sync/tokenBucket.js";
import { GoogleAuth, type ServiceAccountKey } from "./googleAuth.js";
import { HttpClient, HttpError } from "./http.js";
import { Stages, type Fetcher } from "./stages.js";
import type {
  Connector,
  ConnectorCapabilities,
  ListOptions,
  Page,
  SourceEntitlement,
  SourceGrant,
  SourceNonHumanIdentity,
  SourceUser,
} from "./types.js";

/**
 * Google Workspace connector (Admin SDK Directory API, service account with
 * domain-wide delegation, impersonating a read-only admin).
 *
 * Workspace is the HR source of truth for people: it supplies email (which
 * links every other app's accounts to one identity), department, manager,
 * suspension and last login.
 *
 * What it maps:
 * - users: every user in the customer, with `person` attributes
 * - non-human identities: third-party OAuth clients users have authorised
 *   (the "shadow AI agent" surface), as `service` identities
 * - entitlements: admin roles, groups, the OAuth clients themselves, OAuth scopes
 * - grants: admin role assignments, group memberships, user → OAuth client
 *   authorisations, and OAuth client → scope
 *
 * Not covered in v1: group-assigned admin roles, nested groups, and group
 * members from outside the domain (they have no user record, so they count as
 * unresolved). Workspace service accounts live in Google Cloud IAM, not here.
 */

export const GWS_SCOPES = [
  "https://www.googleapis.com/auth/admin.directory.user.readonly",
  "https://www.googleapis.com/auth/admin.directory.group.readonly",
  "https://www.googleapis.com/auth/admin.directory.group.member.readonly",
  "https://www.googleapis.com/auth/admin.directory.rolemanagement.readonly",
  // tokens.list has no read-only scope; Attest only ever calls GET with it.
  "https://www.googleapis.com/auth/admin.directory.user.security",
];

interface GUser {
  id: string;
  primaryEmail: string;
  name?: { fullName?: string };
  isAdmin?: boolean;
  suspended?: boolean;
  archived?: boolean;
  creationTime?: string;
  lastLoginTime?: string;
  orgUnitPath?: string;
  organizations?: { department?: string; title?: string; primary?: boolean }[];
  relations?: { value: string; type: string }[];
}
interface GRole {
  roleId: string;
  roleName: string;
  isSuperAdminRole?: boolean;
  isSystemRole?: boolean;
}
interface GRoleAssignment {
  roleId: string;
  assignedTo: string;
  assigneeType?: "user" | "group";
}
interface GGroup {
  id: string;
  email: string;
  name: string;
  directMembersCount?: string;
}
interface GMember {
  id: string;
  email?: string;
  role: "OWNER" | "MANAGER" | "MEMBER";
  type: "USER" | "GROUP" | "CUSTOMER" | "EXTERNAL";
  status?: string;
}
interface GToken {
  clientId: string;
  displayText?: string;
  anonymous?: boolean;
  nativeApp?: boolean;
  scopes?: string[];
}

/** Google reports "never logged in" as the Unix epoch. */
function loginDate(s: string | undefined): Date | undefined {
  if (!s) return undefined;
  const d = new Date(s);
  return d.getTime() <= 0 ? undefined : d;
}

const oauthClientId = (t: GToken) => `oauth:${t.clientId}`;
const oauthClientEntitlementId = (t: GToken) => `oauth-client:${t.clientId}`;
const oauthScopeId = (scope: string) => `oauth-scope:${scope}`;

/** Rough risk of an OAuth scope: full mailbox/drive/admin access is what reviewers should see first. */
export function oauthScopeRisk(scope: string): Pick<SourceEntitlement, "riskLevel" | "sensitive"> {
  const s = scope.toLowerCase();
  if (s.includes("admin.") || s === "https://mail.google.com/" || /\/auth\/(drive|gmail\.modify|cloud-platform)$/.test(s)) {
    return { riskLevel: "critical", sensitive: true };
  }
  if (s.endsWith(".readonly") || s.endsWith(".metadata") || ["openid", "email", "profile"].some((x) => s.endsWith(x))) {
    return { riskLevel: s.includes("gmail") || s.includes("drive") ? "medium" : "low", sensitive: false };
  }
  return { riskLevel: "high", sensitive: true };
}

export interface GoogleWorkspaceConnectorOptions {
  key: ServiceAccountKey;
  /** Admin to impersonate. */
  adminEmail: string;
  customer?: string;
  baseUrl?: string;
  ratePerSec?: number;
  fetch?: typeof fetch;
}

export class GoogleWorkspaceConnector implements Connector {
  readonly type = "google_workspace" as const;
  readonly capabilities: ConnectorCapabilities = {
    incremental: false,
    lastLogin: true,
    grantLastUsed: false,
    nonHumanIdentities: true,
  };

  private readonly http: HttpClient;
  private readonly customer: string;
  private readonly stages = new Stages();

  constructor(opts: GoogleWorkspaceConnectorOptions) {
    this.customer = opts.customer ?? "my_customer";
    const auth = new GoogleAuth({
      key: opts.key,
      subject: opts.adminEmail,
      scopes: GWS_SCOPES,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
    const rate = opts.ratePerSec ?? 5;
    this.http = new HttpClient({
      baseUrl: opts.baseUrl ?? "https://admin.googleapis.com",
      headers: { accept: "application/json", "user-agent": "attest-sync" },
      authorize: async () => `Bearer ${await auth.accessToken()}`,
      // Google signals quota with 403 + reason, no Retry-After.
      isRateLimitBody: (status, body) => status === 403 && /rateLimitExceeded|userRateLimitExceeded|quotaExceeded/.test(body),
      defaultRetryAfterMs: 30_000,
      bucket: new TokenBucket(rate, Math.max(1, rate * 4)),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
  }

  /** Google lists: rows under a named field, `nextPageToken` for more. */
  private list<R>(path: string, field: string, query: Record<string, string> = {}): Fetcher<R> {
    return async (token) => {
      const { data } = await this.http.get<Record<string, unknown>>(path, {
        ...query,
        maxResults: 200,
        ...(token !== undefined ? { pageToken: token } : {}),
      });
      const next = data.nextPageToken as string | undefined;
      return { rows: (data[field] as R[] | undefined) ?? [], ...(next ? { next } : {}) };
    };
  }

  private users(): Fetcher<GUser> {
    return this.list<GUser>("/admin/directory/v1/users", "users", { customer: this.customer, projection: "full" });
  }

  /** OAuth tokens a user has granted; not paginated by Google. A deleted user's 404 means "none". */
  private tokens(u: GUser): Fetcher<GToken> {
    return this.list<GToken>(`/admin/directory/v1/users/${encodeURIComponent(u.id)}/tokens`, "items");
  }

  private readonly gone = (err: unknown) => err instanceof HttpError && err.status === 404;

  // ------------------------------------------------------------- resources

  listUsers(opts: ListOptions): Promise<Page<SourceUser>> {
    return this.stages.run(
      [
        this.stages.flat(this.users(), (u): SourceUser[] => {
          const org = u.organizations?.find((o) => o.primary) ?? u.organizations?.[0];
          const manager = u.relations?.find((r) => r.type === "manager")?.value;
          const inactive = u.suspended || u.archived;
          const created = u.creationTime ? new Date(u.creationTime) : undefined;
          const lastLogin = loginDate(u.lastLoginTime);
          return [
            {
              externalId: u.id,
              username: u.primaryEmail,
              email: u.primaryEmail,
              ...(u.name?.fullName ? { displayName: u.name.fullName } : {}),
              status: inactive ? "suspended" : "active",
              ...(created ? { createdAt: created } : {}),
              ...(lastLogin ? { lastLoginAt: lastLogin } : {}),
              person: {
                status: inactive ? "suspended" : "active",
                ...(org?.department ? { department: org.department } : {}),
                ...(manager ? { managerEmail: manager } : {}),
              },
              raw: { isAdmin: u.isAdmin ?? false, orgUnitPath: u.orgUnitPath, title: org?.title },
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
        this.stages.nested(
          "users",
          this.users(),
          (u) => this.tokens(u),
          (_u, t): SourceNonHumanIdentity[] => [
            {
              externalId: oauthClientId(t),
              username: t.displayText ?? t.clientId,
              displayName: t.displayText ?? t.clientId,
              kind: "service",
              status: "active",
              raw: { clientId: t.clientId, anonymous: t.anonymous ?? false, nativeApp: t.nativeApp ?? false },
            },
          ],
          { isGone: this.gone },
        ),
      ],
      opts.cursor,
    );
  }

  listEntitlements(opts: ListOptions): Promise<Page<SourceEntitlement>> {
    return this.stages.run<SourceEntitlement>(
      [
        this.stages.flat(this.list<GRole>(`/admin/directory/v1/customer/${this.customer}/roles`, "items"), (r) => [
          {
            externalId: `role:${r.roleId}`,
            name: r.roleName,
            type: "role",
            riskLevel: r.isSuperAdminRole ? "critical" : "high",
            sensitive: true,
            raw: { superAdmin: r.isSuperAdminRole ?? false, system: r.isSystemRole ?? false },
          },
        ]),
        this.stages.flat(this.list<GGroup>("/admin/directory/v1/groups", "groups", { customer: this.customer }), (g) => [
          { externalId: `group:${g.id}`, name: `Group ${g.email}`, type: "group", riskLevel: "medium", raw: { email: g.email, name: g.name } },
        ]),
        this.stages.nested(
          "users",
          this.users(),
          (u) => this.tokens(u),
          (_u, t): SourceEntitlement[] => [
            {
              externalId: oauthClientEntitlementId(t),
              name: `Authorised app: ${t.displayText ?? t.clientId}`,
              type: "scope",
              ...clientRisk(t),
              raw: { clientId: t.clientId },
            },
            ...(t.scopes ?? []).map((scope) => ({
              externalId: oauthScopeId(scope),
              name: `OAuth scope ${scope}`,
              type: "scope" as const,
              ...oauthScopeRisk(scope),
              raw: { scope },
            })),
          ],
          { isGone: this.gone },
        ),
      ],
      opts.cursor,
    );
  }

  listGrants(opts: ListOptions): Promise<Page<SourceGrant>> {
    return this.stages.run<SourceGrant>(
      [
        this.stages.flat(
          this.list<GRoleAssignment>(`/admin/directory/v1/customer/${this.customer}/roleassignments`, "items"),
          (a) =>
            a.assigneeType === "group"
              ? [] // group-assigned roles: not expanded in v1
              : [{ accountExternalId: a.assignedTo, entitlementExternalId: `role:${a.roleId}`, source: "direct" }],
        ),
        this.stages.nested(
          "groups",
          this.list<GGroup>("/admin/directory/v1/groups", "groups", { customer: this.customer }),
          (g) => this.list<GMember>(`/admin/directory/v1/groups/${encodeURIComponent(g.id)}/members`, "members"),
          (g, m) =>
            m.type === "USER" ? [{ accountExternalId: m.id, entitlementExternalId: `group:${g.id}`, source: "direct" }] : [],
          { isGone: this.gone },
        ),
        this.stages.nested(
          "users",
          this.users(),
          (u) => this.tokens(u),
          (u, t): SourceGrant[] => [
            // the person authorised the app...
            { accountExternalId: u.id, entitlementExternalId: oauthClientEntitlementId(t), source: "direct" },
            // ...and the app holds these scopes on their behalf
            ...(t.scopes ?? []).map((scope) => ({
              accountExternalId: oauthClientId(t),
              entitlementExternalId: oauthScopeId(scope),
              source: "direct" as const,
            })),
          ],
          { isGone: this.gone },
        ),
      ],
      opts.cursor,
    );
  }
}

/** An authorised app is as risky as its riskiest scope (capped at high: the scope itself carries critical). */
function clientRisk(t: GToken): Pick<SourceEntitlement, "riskLevel" | "sensitive"> {
  const risks = (t.scopes ?? []).map(oauthScopeRisk);
  const high = risks.some((r) => r.riskLevel === "high" || r.riskLevel === "critical");
  return { riskLevel: high ? "high" : "medium", sensitive: risks.some((r) => r.sensitive) };
}
