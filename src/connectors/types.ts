import type { ConnectorType, EntitlementType, IdentityKind, IdentityStatus, RiskLevel, SyncResource } from "../db/collections.js";

/**
 * Raw records as a connector reports them, before normalisation.
 * Connectors know nothing about Mongo ids; the normaliser links records
 * by `externalId`.
 */
export interface SourceUser {
  externalId: string;
  username: string;
  email?: string;
  displayName?: string;
  status: "active" | "suspended" | "deleted";
  createdAt?: Date;
  lastLoginAt?: Date;
  /** Outside the organisation: outside collaborator, guest, contractor. */
  external?: boolean;
  /** Fingerprint of the credential the account authenticates with (never the secret itself). */
  credentialId?: string;
  /**
   * HR attributes, set only by a source that is authoritative for people
   * (Google Workspace). Other sources leave them out so they never overwrite it.
   */
  person?: {
    department?: string;
    managerEmail?: string;
    /** e.g. a suspended Workspace user is a suspended person, not just a suspended account. */
    status?: IdentityStatus;
  };
  /** Fields the source has that the canonical model doesn't (kept in raw staging). */
  raw: Record<string, unknown>;
}

export interface SourceNonHumanIdentity extends SourceUser {
  kind: Exclude<IdentityKind, "human">;
  /** externalId of the human owner/installer, if the source knows it. */
  ownerExternalId?: string;
  /** Owner's email, when the source knows the person but not their account in this app. */
  ownerEmail?: string;
}

export interface SourceEntitlement {
  externalId: string;
  name: string;
  type: EntitlementType;
  /** The connector knows its app best; the risk engine may raise these, never lower them. */
  riskLevel?: RiskLevel;
  sensitive?: boolean;
  raw: Record<string, unknown>;
}

export interface SourceGrant {
  accountExternalId: string;
  entitlementExternalId: string;
  source: "direct" | "group";
  grantedAt?: Date;
  lastUsedAt?: Date;
}

/** One page of results plus the cursor for the next page (undefined = done). */
export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

export interface ListOptions {
  cursor?: string;
  /** Incremental sync watermark. Connectors that can't filter by time ignore it. */
  updatedSince?: Date;
  signal?: AbortSignal;
}

/** What each connector can actually provide; surfaced in the README's connector table. */
export interface ConnectorCapabilities {
  incremental: boolean;
  lastLogin: boolean;
  grantLastUsed: boolean;
  nonHumanIdentities: boolean;
}

/**
 * Every source app implements this. Adding an app should be one file.
 * Methods are paged so the sync engine can fan out one job per page and
 * resume after a failure from the stored cursor.
 */
export interface Connector {
  readonly type: ConnectorType;
  readonly capabilities: ConnectorCapabilities;
  listUsers(opts: ListOptions): Promise<Page<SourceUser>>;
  listNonHumanIdentities(opts: ListOptions): Promise<Page<SourceNonHumanIdentity>>;
  listEntitlements(opts: ListOptions): Promise<Page<SourceEntitlement>>;
  listGrants(opts: ListOptions): Promise<Page<SourceGrant>>;
}

export type ResourceType = SyncResource;

/** Thrown by connectors on HTTP 429 so the sync engine can honour Retry-After. */
export class RateLimitedError extends Error {
  constructor(readonly retryAfterMs: number) {
    super(`rate limited; retry after ${retryAfterMs}ms`);
    this.name = "RateLimitedError";
  }
}
