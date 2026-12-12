import { TokenBucket } from "../sync/tokenBucket.js";
import { HttpClient, HttpError, hasNextPage } from "./http.js";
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
 * GitHub organisation connector (REST API, org-owner token or GitHub App).
 *
 * What it maps:
 * - users: org members and outside collaborators (`raw.outside`)
 * - non-human identities: GitHub App installations on the org, as `bot`s
 * - entitlements: org roles, teams, per-repo roles, and App permission scopes
 * - grants: org role, team membership, direct repo collaborator role, App scopes
 *
 * What GitHub's free/Team plans don't give us (documented in the README):
 * no member emails (identity linking needs GWS or SAML), no last-login,
 * no per-grant last-used (that's the Enterprise audit log), and no installer
 * for App installations, so NHI owners are unknown.
 */

interface GhUser {
  id: number;
  login: string;
  type: string;
  site_admin: boolean;
}
interface GhTeam {
  id: number;
  slug: string;
  name: string;
  privacy: string;
}
interface GhRepo {
  id: number;
  name: string;
  private: boolean;
  archived: boolean;
}
interface GhCollaborator extends GhUser {
  role_name: string;
}
interface GhInstallation {
  id: number;
  app_id: number;
  app_slug: string;
  target_type: string;
  repository_selection: "all" | "selected";
  permissions: Record<string, string>;
  created_at: string;
  suspended_at: string | null;
}
interface GhInstallations {
  total_count: number;
  installations: GhInstallation[];
}

const PER_PAGE = 100;
const REPO_ROLES = ["admin", "maintain", "write", "triage", "read"] as const;

export interface GitHubConnectorOptions {
  org: string;
  token: string;
  baseUrl?: string;
  /** Client-side smoothing; GitHub's hourly budget is enforced via its own rate-limit headers. */
  ratePerSec?: number;
  fetch?: typeof fetch;
}

export class GitHubConnector implements Connector {
  readonly type = "github" as const;
  readonly capabilities: ConnectorCapabilities = {
    incremental: false,
    lastLogin: false,
    grantLastUsed: false,
    nonHumanIdentities: true,
  };

  private readonly http: HttpClient;
  private readonly org: string;
  private readonly stages = new Stages();

  constructor(opts: GitHubConnectorOptions) {
    this.org = encodeURIComponent(opts.org);
    const rate = opts.ratePerSec ?? 5;
    this.http = new HttpClient({
      baseUrl: opts.baseUrl ?? "https://api.github.com",
      headers: {
        authorization: `Bearer ${opts.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "attest-sync",
      },
      bucket: new TokenBucket(rate, Math.max(1, rate * 4)),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
  }

  /** GitHub pages by number; the token is the page number as a string. */
  private list<R>(path: string, query: Record<string, string> = {}): Fetcher<R> {
    return async (token) => {
      const page = token === undefined ? 1 : Number(token);
      const { data, headers } = await this.http.get<R[]>(path, { ...query, per_page: PER_PAGE, page });
      return { rows: data, ...(hasNextPage(headers) ? { next: String(page + 1) } : {}) };
    };
  }

  /** The installations endpoint wraps its rows in an object. */
  private installations(): Fetcher<GhInstallation> {
    const path = `/orgs/${this.org}/installations`;
    return async (token) => {
      const page = token === undefined ? 1 : Number(token);
      const { data, headers } = await this.http.get<GhInstallations>(path, { per_page: PER_PAGE, page });
      return { rows: data.installations, ...(hasNextPage(headers) ? { next: String(page + 1) } : {}) };
    };
  }

  // ------------------------------------------------------------- resources

  listUsers(opts: ListOptions): Promise<Page<SourceUser>> {
    const toUser = (outside: boolean) => (u: GhUser) => [
      {
        externalId: String(u.id),
        username: u.login,
        status: "active" as const,
        ...(outside ? { external: true } : {}),
        raw: { type: u.type, siteAdmin: u.site_admin, outside },
      },
    ];
    return this.stages.run(
      [
        this.stages.flat(this.list<GhUser>(`/orgs/${this.org}/members`), toUser(false)),
        this.stages.flat(this.list<GhUser>(`/orgs/${this.org}/outside_collaborators`), toUser(true)),
      ],
      opts.cursor,
    );
  }

  listNonHumanIdentities(opts: ListOptions): Promise<Page<SourceNonHumanIdentity>> {
    return this.stages.run(
      [
        this.stages.flat(this.installations(), (inst): SourceNonHumanIdentity[] => [
          {
            externalId: installationExternalId(inst),
            username: inst.app_slug,
            displayName: inst.app_slug,
            kind: "bot",
            status: inst.suspended_at ? "suspended" : "active",
            createdAt: new Date(inst.created_at),
            raw: {
              appId: inst.app_id,
              targetType: inst.target_type,
              repositorySelection: inst.repository_selection,
              permissions: inst.permissions,
            },
          },
        ]),
      ],
      opts.cursor,
    );
  }

  listEntitlements(opts: ListOptions): Promise<Page<SourceEntitlement>> {
    return this.stages.run<SourceEntitlement>(
      [
        Stages.fixed([
          { externalId: "org:admin", name: "Organization owner", type: "role", riskLevel: "critical", sensitive: true, raw: {} },
          { externalId: "org:member", name: "Organization member", type: "role", riskLevel: "low", sensitive: false, raw: {} },
        ]),
        this.stages.flat(this.list<GhTeam>(`/orgs/${this.org}/teams`), (t) => [
          { externalId: `team:${t.slug}`, name: `Team ${t.name}`, type: "group", riskLevel: "medium", raw: { privacy: t.privacy } },
        ]),
        this.stages.flat(this.list<GhRepo>(`/orgs/${this.org}/repos`, { type: "all" }), (r) =>
          REPO_ROLES.map((role) => ({
            externalId: repoEntitlementId(r.name, role),
            name: `${r.name}: ${role}`,
            type: "permission" as const,
            ...repoRoleRisk(role, r.private),
            raw: { repo: r.name, private: r.private, archived: r.archived },
          })),
        ),
        this.stages.flat(this.installations(), (inst) =>
          Object.entries(inst.permissions).map(([perm, level]) => ({
            externalId: appPermissionId(perm, level),
            name: `App permission ${perm}: ${level}`,
            type: "scope" as const,
            riskLevel: level === "admin" ? "critical" : level === "write" ? "high" : "low",
            sensitive: level !== "read",
            raw: { permission: perm, level },
          })),
        ),
      ],
      opts.cursor,
    );
  }

  listGrants(opts: ListOptions): Promise<Page<SourceGrant>> {
    const orgRole = (role: "admin" | "member") =>
      this.stages.flat(this.list<GhUser>(`/orgs/${this.org}/members`, { role }), (u): SourceGrant[] => [
        { accountExternalId: String(u.id), entitlementExternalId: `org:${role}`, source: "direct" },
      ]);
    const gone = (err: unknown) => err instanceof HttpError && err.status === 404; // deleted mid-sync

    return this.stages.run<SourceGrant>(
      [
        orgRole("admin"),
        orgRole("member"),
        this.stages.nested(
          "teams",
          this.list<GhTeam>(`/orgs/${this.org}/teams`),
          (t) => this.list<GhUser>(`/orgs/${this.org}/teams/${encodeURIComponent(t.slug)}/members`),
          (t, u) => [{ accountExternalId: String(u.id), entitlementExternalId: `team:${t.slug}`, source: "direct" }],
          { isGone: gone },
        ),
        this.stages.nested(
          "repos",
          this.list<GhRepo>(`/orgs/${this.org}/repos`, { type: "all" }),
          (r) =>
            this.list<GhCollaborator>(`/repos/${this.org}/${encodeURIComponent(r.name)}/collaborators`, {
              affiliation: "direct",
            }),
          (r, c) => [
            { accountExternalId: String(c.id), entitlementExternalId: repoEntitlementId(r.name, c.role_name), source: "direct" },
          ],
          { isGone: gone },
        ),
        this.stages.flat(this.installations(), (inst) =>
          Object.entries(inst.permissions).map(([perm, level]) => ({
            accountExternalId: installationExternalId(inst),
            entitlementExternalId: appPermissionId(perm, level),
            source: "direct" as const,
          })),
        ),
      ],
      opts.cursor,
    );
  }
}

// ---------------------------------------------------------------- helpers

function installationExternalId(inst: GhInstallation): string {
  return `app:${inst.id}`;
}

function appPermissionId(permission: string, level: string): string {
  return `app-perm:${permission}:${level}`;
}

function repoEntitlementId(repo: string, role: string): string {
  return `repo:${repo}:${role}`;
}

function repoRoleRisk(role: (typeof REPO_ROLES)[number], isPrivate: boolean): Pick<SourceEntitlement, "riskLevel" | "sensitive"> {
  switch (role) {
    case "admin":
      return { riskLevel: "high", sensitive: true };
    case "maintain":
      return { riskLevel: "medium", sensitive: isPrivate };
    case "write":
      return { riskLevel: isPrivate ? "medium" : "low", sensitive: false };
    default:
      return { riskLevel: "low", sensitive: false };
  }
}
