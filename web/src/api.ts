// Shapes the dashboard reads from the API (ids arrive as strings).

export type Severity = "low" | "medium" | "high" | "critical";
export type Decision = "keep" | "revoke" | "downscope";
export type RecValue = Decision | "needs_human";

export interface Campaign {
  _id: string;
  name: string;
  status: string;
  dueAt: string;
  createdAt: string;
  generationMs?: number;
  counts?: { items: number; attention: number; unassigned: number };
}

export interface Reviewer {
  reviewerId: string;
  name: string;
  email: string | null;
  department: string | null;
  total: number;
  pending: number;
  attentionPending: number;
}

export interface Recommendation {
  value: RecValue;
  confidence: number;
  reasons: string[];
  citedEvidenceKeys: string[];
  source: "llm" | "rules";
  model?: string;
  guardrail?: string;
}

export interface ReviewItem {
  _id: string;
  campaignId: string;
  identityId?: string;
  reviewerId?: string;
  routing: { reason: string; warnings: string[] };
  status: "pending" | "decided";
  riskScore: number;
  priority: "attention" | "routine";
  findingTypes: string[];
  recommendation: Recommendation;
  display: {
    identityName: string;
    identityKind?: string;
    entitlementName: string;
    entitlementRisk: Severity;
    sensitive: boolean;
    appName: string;
    account: string;
  };
}

export interface Finding {
  _id: string;
  type: string;
  severity: Severity;
  status: string;
  evidence: Record<string, unknown>;
  detectedAt: string;
}

export interface Metrics {
  items: { total: number; pending: number; decided: number; attention: number; attentionPending: number; unassigned: number };
  decisions: { keep: number; revoke: number; downscope: number };
  medianSecondsPerDecision: number | null;
  rubberStampRate: number | null;
  disagreementRate: number | null;
  overdueItems: number;
  sodCertifiedWithoutExemption: number;
  reviewers: number;
}

export interface RemediationTask {
  _id: string;
  action: Decision;
  status: string;
  dryRunPlan: string;
  createdAt: string;
}

export interface Person {
  _id: string;
  displayName: string;
  email?: string;
  department?: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly body: Record<string, unknown>,
  ) {
    super(message);
  }
}

let onSignedOut: () => void = () => {};
/** Called when the server says the session is gone (expired, or signed out in another tab). */
export function whenSignedOut(fn: () => void) {
  onSignedOut = fn;
}

let actingAs: string | null = null;
/** The signed-in admin reviews on someone's behalf: the dashboard names that reviewer in a header. */
export function setActingAs(id: string | null) {
  actingAs = id && id !== "unassigned" ? id : null;
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { ...(init.body ? { "content-type": "application/json" } : {}) };
  if (actingAs) headers["x-attest-user"] = actingAs;
  const res = await fetch(`/api${path}`, { ...init, headers });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.status === 401 && !path.startsWith("/auth/")) onSignedOut();
  if (!res.ok) throw new ApiError(res.status, String(body.error ?? "error"), String(body.message ?? `Request failed (${res.status})`), body);
  return body as T;
}

export const api = {
  me: () => call<{ user: string; expiresAt: string }>("/auth/me"),
  signIn: (password: string) => call<{ user: string }>("/auth/login", { method: "POST", body: JSON.stringify({ password }) }),
  signOut: () => call<{ ok: true }>("/auth/logout", { method: "POST" }),
  campaigns: () => call<Campaign[]>("/campaigns"),
  metrics: (id: string) => call<Metrics>(`/campaigns/${id}/metrics`),
  reviewers: (id: string) => call<Reviewer[]>(`/campaigns/${id}/reviewers`),
  queue: (id: string, reviewer: string, after?: string) =>
    call<{ items: ReviewItem[]; next?: string }>(
      `/campaigns/${id}/queue?reviewer=${reviewer}&limit=60${after ? `&after=${encodeURIComponent(after)}` : ""}`,
    ),
  item: (id: string) => call<{ item: ReviewItem; findings: Finding[] }>(`/review-items/${id}`),
  decide: (id: string, body: { decision: Decision; comment?: string; exemption?: { reason: string; expiresAt: string } }) =>
    call<{ remediationTask?: RemediationTask; exemption?: unknown }>(`/review-items/${id}/decision`, { method: "POST", body: JSON.stringify(body) }),
  reassign: (id: string, reviewerId: string, force = false) =>
    call<{ warnings: string[] }>(`/review-items/${id}/reassign`, { method: "POST", body: JSON.stringify({ reviewerId, force }) }),
  people: (q: string) => call<Person[]>(`/identities?q=${encodeURIComponent(q)}`),
  remediation: () => call<RemediationTask[]>("/remediation-tasks?limit=200"),
};
