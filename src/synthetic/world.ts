import type { EntitlementType, IdentityKind, IdentityStatus, RiskLevel } from "../db/collections.js";

/**
 * A deterministic synthetic company. Nothing is stored: every person, app,
 * account and grant is a pure function of (seed, index), so a connector can
 * page through 1M grants without holding them in memory, and the same seed
 * always produces the same company.
 *
 * The shape is realistic enough for every risk rule to have something to find,
 * at known rates (see ANOMALIES), and for most access to be ordinary.
 */

export interface WorldParams {
  seed: number;
  people: number;
  nhis: number;
  apps: number;
  contractors: number;
  /** "Today" for the world, so dates are reproducible. ISO string. */
  now: string;
}

export const SCALES = {
  tiny: { people: 300, nhis: 80, apps: 8, contractors: 15 },
  small: { people: 4_000, nhis: 1_000, apps: 30, contractors: 60 },
  full: { people: 40_000, nhis: 10_000, apps: 200, contractors: 500 },
} as const satisfies Record<string, Omit<WorldParams, "seed" | "now">>;
export type Scale = keyof typeof SCALES;

/** Injected anomaly rates; the risk engine should roughly find these. */
export const ANOMALIES = {
  departedPeople: 0.04,
  departedKeepsAccount: 0.5,
  dormantAccount: 0.08,
  dormantGrantOfActiveUser: 0.05,
  peerOutlierGrant: 0.01,
  sodBothSides: 0.04,
  sharedCredentialNhi: 0.03,
  unownedNhi: 0.03,
  contractorSensitive: 0.2,
} as const;

export const DEPARTMENTS = [
  "Engineering",
  "Sales",
  "Marketing",
  "Finance",
  "Support",
  "HR",
  "Legal",
  "Operations",
  "Product",
  "Data",
] as const;
const DEPT_WEIGHTS = [30, 18, 8, 6, 12, 4, 3, 7, 6, 6];

// Ordinary first and last names, combined by hash: readable in a demo, and nobody in particular.
const FIRST = [
  "Ava", "Noah", "Priya", "Mateo", "Chloe", "Kwame", "Mei", "Lucas", "Amara", "Jonas", "Sofia", "Ravi", "Hannah", "Diego", "Yuki", "Omar",
  "Elena", "Theo", "Nadia", "Samuel", "Leila", "Ethan", "Ines", "Kofi", "Grace", "Arjun", "Maya", "Felix", "Zara", "Daniel", "Aiko", "Marcus",
  "Isla", "Tomás", "Freya", "Hassan", "Lena", "Oscar", "Nia", "Victor", "Rosa", "Kenji", "Clara", "Idris", "Julia", "Mohan", "Elsa", "Andre",
] as const;
const LAST = [
  "Okafor", "Lindqvist", "Patel", "Moreau", "Nakamura", "Alvarez", "Chen", "Haddad", "Kowalski", "Mensah", "Rossi", "Fischer", "Iyer", "Brennan",
  "Santos", "Novak", "Kimura", "Osei", "Varga", "Reyes", "Holm", "Dubois", "Sharma", "Becker", "Costa", "Murphy", "Tanaka", "Abara", "Jensen",
  "Silva", "Petrov", "Nguyen", "Walsh", "Ortiz", "Larsen", "Kaur", "Bianchi", "Adeyemi", "Schmidt", "Park", "Quinn", "Mbeki", "Duarte", "Weiss",
] as const;

/** Tool names by the department that mostly uses them (made up, so no real product is implied). */
const APP_NAMES: Record<string, readonly string[]> = {
  Engineering: ["Code Review", "CI Pipelines", "Cloud Console", "Feature Flags", "Error Tracker", "Log Search", "Container Registry", "Incident Pager", "Secrets Vault", "Build Cache"],
  Sales: ["Sales CRM", "Quote Builder", "Deal Desk", "Contract Signing", "Lead Router"],
  Marketing: ["Campaign Studio", "Web CMS", "Ad Accounts", "Social Scheduler"],
  Finance: ["Expense Reports", "Billing Portal", "Treasury", "Tax Filing"],
  Support: ["Help Desk", "Live Chat", "Knowledge Base", "Call Center"],
  HR: ["Payroll", "Recruiting", "Benefits Portal", "Performance Reviews"],
  Legal: ["Contract Vault", "eDiscovery", "Policy Library"],
  Operations: ["Procurement", "Asset Inventory", "Facilities Booking", "Vendor Portal"],
  Product: ["Roadmap Board", "Design Files", "User Research", "Product Analytics"],
  Data: ["Data Warehouse", "BI Dashboards", "Notebook Server", "ETL Scheduler"],
};

const NHI_PURPOSES = [
  "invoice-triage", "release", "backup", "billing-sync", "lead-scoring", "ticket-routing", "deploy", "reporting", "access-sync", "on-call",
  "data-export", "metrics", "doc-summarizer", "pr-review", "churn-alerts", "payroll-sync", "contract-review", "search-indexer",
] as const;

export const DIRECTORY_APP = 0;
export const FINANCE_APP = 1;
const CORE_APPS = new Set([2, 3, 4]);

export interface Person {
  index: number;
  email: string;
  name: string;
  department: string;
  managerIndex?: number;
  status: IdentityStatus;
  contractor: boolean;
}

export interface NonHuman {
  index: number;
  app: number;
  kind: Exclude<IdentityKind, "human">;
  ownerIndex?: number;
  credentialId: string;
  suspended: boolean;
}

export interface WorldEntitlement {
  key: string;
  name: string;
  type: EntitlementType;
  riskLevel: RiskLevel;
  sensitive: boolean;
}

export interface WorldAccount {
  externalId: string;
  person?: Person;
  nhi?: NonHuman;
  lastLoginDaysAgo: number;
  grants: { entitlement: string; lastUsedDaysAgo?: number }[];
}

/** Fast 32-bit hash of the seed and some integers; the world's only source of "randomness". */
function mix(seed: number, xs: number[]): number {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (const x of xs) {
    h = Math.imul(h ^ (x | 0), 0x01000193);
    h ^= h >>> 15;
    h = Math.imul(h, 0x2c1b3c6d);
    h ^= h >>> 12;
  }
  h = Math.imul(h ^ (h >>> 16), 0x297a2d39);
  return (h ^ (h >>> 15)) >>> 0;
}

// Salts so independent decisions don't correlate.
const S = {
  dept: 1, status: 2, manager: 3, adopt: 4, viewer: 5, editor: 6, member: 7, lead: 8, admin: 9,
  outlier: 10, outlierPick: 11, login: 12, loginDays: 13, used: 14, usedDays: 15, finRole: 16,
  sod: 17, nhiApp: 18, nhiKind: 19, nhiOwner: 20, nhiShared: 21, nhiSharedPick: 22, nhiRead: 23,
  nhiWrite: 24, nhiAdmin: 25, nhiSusp: 26, home: 27, homeCount: 28, cApps: 29, cApp: 30, cRole: 31,
  cSens: 32, departedKeep: 33, nhiUsed: 34, owner: 35, ownerless: 36, first: 37, last: 38, nhiName: 39,
} as const;

export class World {
  readonly now: Date;
  private readonly deptMembers = new Map<string, number[]>();

  constructor(readonly params: WorldParams) {
    this.now = new Date(params.now);
    for (let i = 0; i < params.people; i++) {
      const d = this.department(i);
      let list = this.deptMembers.get(d);
      if (!list) this.deptMembers.set(d, (list = []));
      list.push(i);
    }
  }

  /** Uniform in [0, 1) for these coordinates. */
  rand(salt: number, ...xs: number[]): number {
    return mix(this.params.seed, [salt, ...xs]) / 2 ** 32;
  }

  private pick<T>(items: readonly T[], salt: number, ...xs: number[]): T {
    return items[Math.floor(this.rand(salt, ...xs) * items.length)]!;
  }

  // ------------------------------------------------------------- people

  private department(i: number): string {
    const total = DEPT_WEIGHTS.reduce((a, b) => a + b, 0);
    let r = this.rand(S.dept, i) * total;
    for (let d = 0; d < DEPARTMENTS.length; d++) {
      r -= DEPT_WEIGHTS[d]!;
      if (r < 0) return DEPARTMENTS[d]!;
    }
    return DEPARTMENTS[0];
  }

  get humanCount(): number {
    return this.params.people + this.params.contractors;
  }

  /** Indices [0, people) are employees; [people, people + contractors) are contractors. */
  person(i: number): Person {
    if (i >= this.params.people) {
      const c = i - this.params.people;
      return { index: i, email: `c${c}@partner.test`, name: `${this.fullName(i)} (contractor)`, department: "External", status: "active", contractor: true };
    }
    const department = this.department(i);
    const r = this.rand(S.status, i);
    const status: IdentityStatus = r < ANOMALIES.departedPeople ? "departed" : r < ANOMALIES.departedPeople + 0.01 ? "suspended" : "active";
    // Managers are drawn from the first 5% of each department.
    const members = this.deptMembers.get(department) ?? [];
    const pool = members.slice(0, Math.max(1, Math.ceil(members.length * 0.05)));
    const manager = this.pick(pool, S.manager, i);
    return {
      index: i,
      email: `p${i}@acme.test`,
      name: this.fullName(i),
      department,
      ...(manager !== i ? { managerIndex: manager } : {}),
      status,
      contractor: false,
    };
  }

  // --------------------------------------------------------------- apps

  /** Departments that use an app heavily. Core apps are used by everyone. */
  homeDepartments(app: number): readonly string[] {
    if (CORE_APPS.has(app)) return DEPARTMENTS;
    if (app === FINANCE_APP) return ["Finance"];
    const n = 1 + Math.floor(this.rand(S.homeCount, app) * 2);
    const homes = new Set<string>();
    for (let k = 0; homes.size < n; k++) homes.add(this.pick(DEPARTMENTS, S.home, app, k));
    return [...homes];
  }

  fullName(i: number): string {
    return `${this.pick(FIRST, S.first, i)} ${this.pick(LAST, S.last, i)}`;
  }

  private readonly appNameCache = new Map<number, string>();

  /** A department-appropriate tool name; the nth app for a department takes the nth name in its list. */
  appName(app: number): string {
    if (app === DIRECTORY_APP) return "HR Directory";
    if (app === FINANCE_APP) return "Finance ERP";
    if (CORE_APPS.has(app)) return ["Mail", "Chat", "Wiki"][app - 2]!;
    const cached = this.appNameCache.get(app);
    if (cached) return cached;
    const dept = this.homeDepartments(app)[0]!;
    let ordinal = 0;
    for (let a = 0; a < app; a++) if (!CORE_APPS.has(a) && a !== DIRECTORY_APP && a !== FINANCE_APP && this.homeDepartments(a)[0] === dept) ordinal++;
    const pool = APP_NAMES[dept] ?? [dept];
    const base = pool[ordinal % pool.length]!;
    const name = ordinal < pool.length ? base : `${base} ${Math.floor(ordinal / pool.length) + 1}`;
    this.appNameCache.set(app, name);
    return name;
  }

  /** e.g. "deploy-bot", "svc-billing-sync", "Invoice triage agent". */
  nhiName(j: number, kind: string): string {
    const purpose = this.pick(NHI_PURPOSES, S.nhiName, j);
    const n = Math.floor(j / NHI_PURPOSES.length) + 1;
    if (kind === "agent") return `${purpose[0]!.toUpperCase()}${purpose.slice(1).replace(/-/g, " ")} agent ${n}`;
    if (kind === "bot") return `${purpose}-bot-${n}`;
    return `svc-${purpose}-${n}`;
  }

  /**
   * The app's owner, its default reviewer: someone senior in its first home
   * department. About 10% of apps have no owner, so their items route to managers.
   */
  appOwnerIndex(app: number): number | undefined {
    if (this.rand(S.ownerless, app) < 0.1) return undefined;
    const dept = app === DIRECTORY_APP ? "HR" : this.homeDepartments(app)[0]!;
    const members = this.deptMembers.get(dept) ?? [];
    const pool = members.slice(0, Math.max(1, Math.ceil(members.length * 0.05)));
    return pool.length > 0 ? this.pick(pool, S.owner, app) : undefined;
  }

  entitlements(app: number): WorldEntitlement[] {
    if (app === DIRECTORY_APP) {
      return [{ key: "employee", name: "Employee", type: "role", riskLevel: "low", sensitive: false }];
    }
    const list: WorldEntitlement[] = [
      { key: "admin", name: "Admin", type: "role", riskLevel: "critical", sensitive: true },
      { key: "editor", name: "Editor", type: "role", riskLevel: "medium", sensitive: false },
      { key: "viewer", name: "Viewer", type: "role", riskLevel: "low", sensitive: false },
      { key: "api:read", name: "API read", type: "scope", riskLevel: "low", sensitive: false },
      { key: "api:write", name: "API write", type: "scope", riskLevel: "high", sensitive: false },
      { key: "api:admin", name: "API admin (org-wide)", type: "scope", riskLevel: "critical", sensitive: true },
    ];
    for (const d of this.homeDepartments(app)) {
      list.push(
        { key: `${d}:member`, name: `${d} member`, type: "group", riskLevel: "medium", sensitive: false },
        { key: `${d}:lead`, name: `${d} lead`, type: "role", riskLevel: "high", sensitive: true },
      );
    }
    if (app === FINANCE_APP) {
      list.push(
        { key: "vendor-create", name: "Create vendors", type: "permission", riskLevel: "high", sensitive: true },
        { key: "payment-approve", name: "Approve payments", type: "permission", riskLevel: "high", sensitive: true },
      );
    }
    return list;
  }

  // ----------------------------------------------------------- accounts

  /** The account person i has in an app, or undefined. */
  humanAccount(app: number, i: number): WorldAccount | undefined {
    const p = this.person(i);
    if (app === DIRECTORY_APP) {
      if (p.contractor) return undefined;
      return { externalId: `p${i}`, person: p, lastLoginDaysAgo: 0, grants: [{ entitlement: "employee" }] };
    }

    if (p.contractor) return this.contractorAccount(app, p);

    const homes = this.homeDepartments(app);
    const isHome = homes.includes(p.department);
    const adoption = CORE_APPS.has(app) ? 0.95 : app === FINANCE_APP ? (isHome ? 0.9 : 0.02) : isHome ? 0.35 : 0.01;
    if (this.rand(S.adopt, app, i) >= adoption) return undefined;
    if (p.status !== "active" && this.rand(S.departedKeep, app, i) >= ANOMALIES.departedKeepsAccount) return undefined;

    const dormant = this.rand(S.login, app, i) < ANOMALIES.dormantAccount;
    const lastLoginDaysAgo = dormant
      ? 91 + Math.floor(this.rand(S.loginDays, app, i) * 300)
      : Math.floor(this.rand(S.loginDays, app, i) * 45);

    const keys: string[] = [];
    if (this.rand(S.viewer, app, i) < 0.8) keys.push("viewer");
    if (this.rand(S.editor, app, i) < 0.3) keys.push("editor");
    if (isHome && homes.length > 0) {
      if (this.rand(S.member, app, i) < 0.7) keys.push(`${p.department}:member`);
      if (this.rand(S.lead, app, i) < 0.05) keys.push(`${p.department}:lead`);
    }
    if (this.rand(S.admin, app, i) < (p.department === "Engineering" ? 0.01 : 0.003)) keys.push("admin");

    // Over-privilege: a role normally held by another department.
    const others = homes.filter((d) => d !== p.department);
    if (others.length > 0 && this.rand(S.outlier, app, i) < ANOMALIES.peerOutlierGrant) {
      const d = this.pick(others, S.outlierPick, app, i);
      keys.push(this.rand(S.outlierPick, app, i, 1) < 0.5 ? `${d}:lead` : `${d}:member`);
    }

    // Finance ERP: segregation of duties between creating vendors and approving payments.
    if (app === FINANCE_APP && isHome) {
      if (this.rand(S.sod, i) < ANOMALIES.sodBothSides) keys.push("vendor-create", "payment-approve");
      else keys.push(this.rand(S.finRole, i) < 0.5 ? "vendor-create" : "payment-approve");
    }
    if (keys.length === 0) keys.push("viewer");

    return { externalId: `p${i}`, person: p, lastLoginDaysAgo, grants: this.withUsage(app, i, keys, lastLoginDaysAgo) };
  }

  /** Contractors: a few non-core apps each, sometimes with sensitive roles. */
  private contractorAccount(app: number, p: Person): WorldAccount | undefined {
    if (app === FINANCE_APP || CORE_APPS.has(app) || this.params.apps <= 5) return undefined;
    const appsEach = 2 + Math.floor(this.rand(S.cApps, p.index) * 3);
    const chosen = new Set<number>();
    for (let k = 0; chosen.size < Math.min(appsEach, this.params.apps - 5); k++) {
      chosen.add(5 + Math.floor(this.rand(S.cApp, p.index, k) * (this.params.apps - 5)));
    }
    if (!chosen.has(app)) return undefined;
    const keys = [this.rand(S.cRole, app, p.index) < 0.6 ? "viewer" : "editor"];
    if (this.rand(S.cSens, app, p.index) < ANOMALIES.contractorSensitive) {
      const homes = this.homeDepartments(app);
      keys.push(homes.length > 0 ? `${this.pick(homes, S.cSens, app, p.index, 1)}:lead` : "admin");
    }
    const lastLoginDaysAgo = Math.floor(this.rand(S.loginDays, app, p.index) * 30);
    return { externalId: `c${p.index - this.params.people}`, person: p, lastLoginDaysAgo, grants: this.withUsage(app, p.index, keys, lastLoginDaysAgo) };
  }

  /** Last-used per grant: known for ~70%; some grants go unused while the user stays active. */
  private withUsage(app: number, i: number, keys: string[], loginDaysAgo: number): WorldAccount["grants"] {
    return [...new Set(keys)].map((entitlement, k) => {
      if (this.rand(S.used, app, i, k) >= 0.7) return { entitlement };
      const stale = loginDaysAgo > 90 || this.rand(S.usedDays, app, i, k, 1) < ANOMALIES.dormantGrantOfActiveUser;
      const days = stale
        ? Math.max(loginDaysAgo, 100 + Math.floor(this.rand(S.usedDays, app, i, k) * 250))
        : loginDaysAgo + Math.floor(this.rand(S.usedDays, app, i, k) * 20);
      return { entitlement, lastUsedDaysAgo: days };
    });
  }

  // -------------------------------------------------------- non-humans

  nhi(j: number): NonHuman {
    const k = this.rand(S.nhiKind, j);
    const kind = k < 0.4 ? "agent" : k < 0.8 ? "service" : "bot";
    const unowned = this.rand(S.nhiOwner, j, 1) < ANOMALIES.unownedNhi;
    // A shared credential: this NHI reuses the token of one of the few NHIs
    // before it, and lives in the same app (that's where the token works).
    const partner = j > 0 && this.rand(S.nhiShared, j) < ANOMALIES.sharedCredentialNhi
      ? this.nhi(Math.max(0, j - 1 - Math.floor(this.rand(S.nhiSharedPick, j) * 3)))
      : undefined;
    return {
      index: j,
      app: partner?.app ?? 1 + Math.floor(this.rand(S.nhiApp, j) * (this.params.apps - 1)),
      kind,
      ...(unowned ? {} : { ownerIndex: Math.floor(this.rand(S.nhiOwner, j) * this.params.people) }),
      credentialId: partner?.credentialId ?? `cred-${j}`,
      suspended: this.rand(S.nhiSusp, j) < 0.03,
    };
  }

  nhiAccount(app: number, j: number): WorldAccount | undefined {
    const n = this.nhi(j);
    if (n.app !== app) return undefined;
    const keys = ["api:read"];
    if (this.rand(S.nhiWrite, j) < 0.5) keys.push("api:write");
    const adminRate = n.kind === "agent" ? 0.01 : n.kind === "service" ? 0.04 : 0;
    if (this.rand(S.nhiAdmin, j) < adminRate) keys.push("api:admin");
    const dormant = this.rand(S.nhiUsed, j) < 0.1;
    const lastLoginDaysAgo = dormant ? 120 + Math.floor(this.rand(S.nhiUsed, j, 1) * 200) : Math.floor(this.rand(S.nhiUsed, j, 1) * 7);
    return {
      externalId: `nhi-${j}`,
      nhi: n,
      lastLoginDaysAgo,
      grants: keys.map((entitlement) => ({ entitlement, lastUsedDaysAgo: lastLoginDaysAgo })),
    };
  }

  daysAgo(days: number): Date {
    return new Date(this.now.getTime() - days * 86_400_000);
  }
}
