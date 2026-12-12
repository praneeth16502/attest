import { DIRECTORY_APP, World, type WorldAccount, type WorldParams } from "../synthetic/world.js";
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
 * One app of the synthetic company (see src/synthetic/world.ts). App 0 is the
 * HR directory: authoritative for people, like Google Workspace. Every other
 * app has accounts for some people, some contractors and some non-human
 * identities, with last-login and last-used data the real free-tier APIs lack.
 *
 * The cursor is an index into the population; each page scans `window`
 * indices, so pages hold a variable number of records (possibly none).
 */
export class SyntheticConnector implements Connector {
  readonly type = "synthetic" as const;
  readonly capabilities: ConnectorCapabilities = {
    incremental: false,
    lastLogin: true,
    grantLastUsed: true,
    nonHumanIdentities: true,
  };

  constructor(
    private readonly world: World,
    private readonly app: number,
    private readonly window = 1_000,
  ) {}

  static fromConfig(config: Record<string, string>): SyntheticConnector {
    const params = JSON.parse(config.world ?? "null") as WorldParams | null;
    if (!params || config.app === undefined) throw new Error("synthetic connector needs config.world and config.app");
    return new SyntheticConnector(new World(params), Number(config.app), config.window ? Number(config.window) : undefined);
  }

  /** Scans [offset, offset + window) of `total` and maps what exists. */
  private scan<T>(total: number, opts: ListOptions, f: (index: number) => T[]): Page<T> {
    const start = Number(opts.cursor ?? "0");
    const end = Math.min(total, start + this.window);
    const items: T[] = [];
    for (let i = start; i < end; i++) items.push(...f(i));
    return { items, ...(end < total ? { nextCursor: String(end) } : {}) };
  }

  /** Humans first, then NHIs, in one index space (grants need both). */
  private account(index: number): WorldAccount | undefined {
    const humans = this.world.humanCount;
    return index < humans ? this.world.humanAccount(this.app, index) : this.world.nhiAccount(this.app, index - humans);
  }

  async listUsers(opts: ListOptions): Promise<Page<SourceUser>> {
    return this.scan(this.world.humanCount, opts, (i) => {
      const a = this.world.humanAccount(this.app, i);
      if (!a?.person) return [];
      const p = a.person;
      const directory = this.app === DIRECTORY_APP;
      const manager = p.managerIndex !== undefined ? this.world.person(p.managerIndex).email : undefined;
      return [
        {
          externalId: a.externalId,
          username: p.email,
          email: p.email,
          displayName: p.name,
          status: directory && p.status !== "active" ? "suspended" : "active",
          lastLoginAt: this.world.daysAgo(a.lastLoginDaysAgo),
          ...(p.contractor ? { external: true } : {}),
          ...(directory
            ? { person: { department: p.department, status: p.status, ...(manager ? { managerEmail: manager } : {}) } }
            : {}),
          raw: {},
        },
      ];
    });
  }

  async listNonHumanIdentities(opts: ListOptions): Promise<Page<SourceNonHumanIdentity>> {
    if (this.app === DIRECTORY_APP) return { items: [] };
    return this.scan(this.world.params.nhis, opts, (j) => {
      const a = this.world.nhiAccount(this.app, j);
      if (!a?.nhi) return [];
      const n = a.nhi;
      return [
        {
          externalId: a.externalId,
          username: `${n.kind}-${j}`,
          displayName: this.world.nhiName(j, n.kind),
          kind: n.kind,
          status: n.suspended ? "suspended" : "active",
          lastLoginAt: this.world.daysAgo(a.lastLoginDaysAgo),
          credentialId: n.credentialId,
          ...(n.ownerIndex !== undefined ? { ownerEmail: this.world.person(n.ownerIndex).email } : {}),
          raw: {},
        },
      ];
    });
  }

  async listEntitlements(_opts: ListOptions): Promise<Page<SourceEntitlement>> {
    return {
      items: this.world.entitlements(this.app).map((e) => ({
        externalId: e.key,
        name: e.name,
        type: e.type,
        riskLevel: e.riskLevel,
        sensitive: e.sensitive,
        raw: {},
      })),
    };
  }

  async listGrants(opts: ListOptions): Promise<Page<SourceGrant>> {
    const total = this.world.humanCount + (this.app === DIRECTORY_APP ? 0 : this.world.params.nhis);
    return this.scan(total, opts, (i) => {
      const a = this.account(i);
      if (!a) return [];
      return a.grants.map((g) => ({
        accountExternalId: a.externalId,
        entitlementExternalId: g.entitlement,
        source: g.entitlement.endsWith(":member") ? ("group" as const) : ("direct" as const),
        ...(g.lastUsedDaysAgo !== undefined ? { lastUsedAt: this.world.daysAgo(g.lastUsedDaysAgo) } : {}),
      }));
    });
  }
}
