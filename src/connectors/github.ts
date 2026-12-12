import { TokenBucket } from "../sync/tokenBucket.js";
import { HttpClient, HttpError, hasNextPage } from "./http.js";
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

/** Pagination state across a sequence of stages, some of which nest (e.g. teams → members). */
interface Cursor {
  /** stage index */
  s: number;
  /** page of the (outer) list */
  p: number;
  /** index of the current item within the outer page (nested stages) */
  i: number;
  /** page of the inner list (nested stages) */
  ip: number;
}
type Position = Omit<Cursor, "s">;
const START: Position = { p: 1, i: 0, ip: 1 };

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}
export function decodeCursor(s: string): Cursor {
  const c = JSON.parse(Buffer.from(s, "base64url").toString()) as Cursor;
  if (![c.s, c.p, c.i, c.ip].every(Number.isInteger)) throw new Error("invalid cursor");
  return c;
}

/** One stage returns a page of items and where to continue; no `next` means the stage is done. */
type Step<T> = (pos: Position) => Promise<{ items: T[]; next?: Position }>;

const PER_PAGE = 100;
const REPO_ROLES = ["admin", "maintain", "write", "triage", "read"] as const;
const OUTER_CACHE_SIZE = 32;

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
  /** Outer list pages (teams, repos) reused across the inner-page calls of nested stages. */
  private readonly outerCache = new Map<string, Promise<{ rows: unknown[]; hasNext: boolean }>>();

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

  // ------------------------------------------------------------- resources

  listUsers(opts: ListOptions): Promise<Page<SourceUser>> {
    const toUser = (outside: boolean) => (u: GhUser) => [
      {
        externalId: String(u.id),
        username: u.login,
        status: "active" as const,
        raw: { type: u.type, siteAdmin: u.site_admin, outside },
      },
    ];
    return this.run(
      [
        this.flat<GhUser, SourceUser>(`/orgs/${this.org}/members`, {}, toUser(false)),
        this.flat<GhUser, SourceUser>(`/orgs/${this.org}/outside_collaborators`, {}, toUser(true)),
      ],
      opts.cursor,
    );
  }

  listNonHumanIdentities(opts: ListOptions): Promise<Page<SourceNonHumanIdentity>> {
    return this.run(
      [
        this.flat<GhInstallation, SourceNonHumanIdentity, GhInstallations>(
          `/orgs/${this.org}/installations`,
          {},
          (inst) => [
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
          ],
          (data: GhInstallations) => data.installations,
        ),
      ],
      opts.cursor,
    );
  }

  listEntitlements(opts: ListOptions): Promise<Page<SourceEntitlement>> {
    const orgRoles: Step<SourceEntitlement> = async () => ({
      items: [
        { externalId: "org:admin", name: "Organization owner", type: "role", riskLevel: "critical", sensitive: true, raw: {} },
        { externalId: "org:member", name: "Organization member", type: "role", riskLevel: "low", sensitive: false, raw: {} },
      ],
    });
    return this.run(
      [
        orgRoles,
        this.flat<GhTeam, SourceEntitlement>(`/orgs/${this.org}/teams`, {}, (t) => [
          { externalId: `team:${t.slug}`, name: `Team ${t.name}`, type: "group", riskLevel: "medium", raw: { privacy: t.privacy } },
        ]),
        this.flat<GhRepo, SourceEntitlement>(`/orgs/${this.org}/repos`, { type: "all" }, (r) =>
          REPO_ROLES.map((role) => ({
            externalId: repoEntitlementId(r.name, role),
            name: `${r.name}: ${role}`,
            type: "permission" as const,
            ...repoRoleRisk(role, r.private),
            raw: { repo: r.name, private: r.private, archived: r.archived },
          })),
        ),
        this.flat<GhInstallation, SourceEntitlement, GhInstallations>(
          `/orgs/${this.org}/installations`,
          {},
          (inst) =>
            Object.entries(inst.permissions).map(([perm, level]) => ({
              externalId: appPermissionId(perm, level),
              name: `App permission ${perm}: ${level}`,
              type: "scope" as const,
              riskLevel: level === "admin" ? "critical" : level === "write" ? "high" : "low",
              sensitive: level !== "read",
              raw: { permission: perm, level },
            })),
          (data: GhInstallations) => data.installations,
        ),
      ],
      opts.cursor,
    );
  }

  listGrants(opts: ListOptions): Promise<Page<SourceGrant>> {
    const orgRole = (role: "admin" | "member") =>
      this.flat<GhUser, SourceGrant>(`/orgs/${this.org}/members`, { role }, (u) => [
        { accountExternalId: String(u.id), entitlementExternalId: `org:${role}`, source: "direct" },
      ]);
    return this.run(
      [
        orgRole("admin"),
        orgRole("member"),
        this.nested<GhTeam, GhUser, SourceGrant>(
          `/orgs/${this.org}/teams`,
          {},
          (t) => `/orgs/${this.org}/teams/${encodeURIComponent(t.slug)}/members`,
          {},
          (t, u) => [{ accountExternalId: String(u.id), entitlementExternalId: `team:${t.slug}`, source: "direct" }],
        ),
        this.nested<GhRepo, GhCollaborator, SourceGrant>(
          `/orgs/${this.org}/repos`,
          { type: "all" },
          (r) => `/repos/${this.org}/${encodeURIComponent(r.name)}/collaborators`,
          { affiliation: "direct" },
          (r, c) => [
            { accountExternalId: String(c.id), entitlementExternalId: repoEntitlementId(r.name, c.role_name), source: "direct" },
          ],
        ),
        this.flat<GhInstallation, SourceGrant, GhInstallations>(
          `/orgs/${this.org}/installations`,
          {},
          (inst) =>
            Object.entries(inst.permissions).map(([perm, level]) => ({
              accountExternalId: installationExternalId(inst),
              entitlementExternalId: appPermissionId(perm, level),
              source: "direct" as const,
            })),
          (data: GhInstallations) => data.installations,
        ),
      ],
      opts.cursor,
    );
  }

  // ------------------------------------------------------------ pagination

  /** Runs the stage the cursor points at and returns the cursor for what comes next. */
  private async run<T>(stages: Step<T>[], cursor: string | undefined): Promise<Page<T>> {
    const c: Cursor = cursor ? decodeCursor(cursor) : { s: 0, ...START };
    const stage = stages[c.s];
    if (!stage) return { items: [] };
    const { items, next } = await stage({ p: c.p, i: c.i, ip: c.ip });
    if (next) return { items, nextCursor: encodeCursor({ s: c.s, ...next }) };
    if (c.s + 1 < stages.length) return { items, nextCursor: encodeCursor({ s: c.s + 1, ...START }) };
    return { items };
  }

  /** A plain paged list: one request per call. */
  private flat<R, T, D = R[]>(
    path: string,
    query: Record<string, string>,
    map: (row: R) => T[],
    extract: (data: D) => R[] = (data) => data as unknown as R[],
  ): Step<T> {
    return async (pos) => {
      const { data, headers } = await this.http.get<D>(path, { ...query, per_page: PER_PAGE, page: pos.p });
      return {
        items: extract(data).flatMap(map),
        ...(hasNextPage(headers) ? { next: { p: pos.p + 1, i: 0, ip: 1 } } : {}),
      };
    };
  }

  /**
   * A list per item of another list (teams → members, repos → collaborators).
   * Each call fetches one inner page; the outer page is cached so walking its
   * items doesn't refetch it every time.
   */
  private nested<O, R, T>(
    outerPath: string,
    outerQuery: Record<string, string>,
    innerPath: (outer: O) => string,
    innerQuery: Record<string, string>,
    map: (outer: O, row: R) => T[],
  ): Step<T> {
    return async (pos) => {
      const outer = await this.outerPage<O>(outerPath, outerQuery, pos.p);
      const item = outer.rows[pos.i];
      if (item === undefined) {
        return outer.hasNext ? { items: [], next: { p: pos.p + 1, i: 0, ip: 1 } } : { items: [] };
      }

      let rows: R[] = [];
      let innerHasNext = false;
      try {
        const res = await this.http.get<R[]>(innerPath(item), { ...innerQuery, per_page: PER_PAGE, page: pos.ip });
        rows = res.data;
        innerHasNext = hasNextPage(res.headers);
      } catch (err) {
        // The team or repo was deleted between listing and reading it: nothing to grant.
        if (!(err instanceof HttpError && err.status === 404)) throw err;
      }

      const items = rows.flatMap((r) => map(item, r));
      if (innerHasNext) return { items, next: { p: pos.p, i: pos.i, ip: pos.ip + 1 } };
      if (pos.i + 1 < outer.rows.length) return { items, next: { p: pos.p, i: pos.i + 1, ip: 1 } };
      if (outer.hasNext) return { items, next: { p: pos.p + 1, i: 0, ip: 1 } };
      return { items };
    };
  }

  private outerPage<O>(path: string, query: Record<string, string>, page: number): Promise<{ rows: O[]; hasNext: boolean }> {
    const key = `${path}?${new URLSearchParams(query).toString()}#${page}`;
    let hit = this.outerCache.get(key);
    if (!hit) {
      hit = this.http.get<unknown[]>(path, { ...query, per_page: PER_PAGE, page }).then(({ data, headers }) => ({
        rows: data,
        hasNext: hasNextPage(headers),
      }));
      hit.catch(() => this.outerCache.delete(key)); // don't cache failures
      this.outerCache.set(key, hit);
      if (this.outerCache.size > OUTER_CACHE_SIZE) {
        const oldest = this.outerCache.keys().next().value;
        if (oldest !== undefined) this.outerCache.delete(oldest);
      }
    }
    return hit as Promise<{ rows: O[]; hasNext: boolean }>;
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
