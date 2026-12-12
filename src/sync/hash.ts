import { createHash } from "node:crypto";

/**
 * JSON with object keys sorted at every level, so two records with the same
 * content hash the same whatever order the source API returned fields in.
 * Dates are serialised as ISO strings; undefined fields are dropped.
 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(normalise(value));
}

function normalise(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normalise);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = normalise(v);
    }
    return out;
  }
  return value;
}

/** Content hash used to skip rewriting records a sync found unchanged. */
export function sourceHash(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("base64url").slice(0, 22);
}
