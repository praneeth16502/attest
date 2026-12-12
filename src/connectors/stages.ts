import type { Page } from "./types.js";

/**
 * Pagination shared by all connectors. A resource is a sequence of stages
 * (e.g. GitHub users = members, then outside collaborators). A stage is either
 * a plain paged list or a nested one (teams → members). The cursor handed to
 * the sync engine records where we are:
 *
 *   s  stage index
 *   o  page token of the (outer) list; absent = first page
 *   i  index of the current item in the outer page (nested stages)
 *   n  page token of the inner list (nested stages)
 *
 * Tokens are opaque strings, so page numbers (GitHub), pageTokens (Google)
 * and cursors (Slack) all fit.
 */
export interface Position {
  o?: string;
  i: number;
  n?: string;
}
interface Cursor extends Position {
  s: number;
}

const START: Position = { i: 0 };

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}

export function decodeCursor(s: string): Cursor {
  const c = JSON.parse(Buffer.from(s, "base64url").toString()) as Cursor;
  const tokenOk = (t: unknown) => t === undefined || typeof t === "string";
  if (!Number.isInteger(c.s) || !Number.isInteger(c.i) || !tokenOk(c.o) || !tokenOk(c.n)) {
    throw new Error("invalid cursor");
  }
  return c;
}

/** One page of a list API: rows plus the token for the next page (undefined = last page). */
export interface ListPage<R> {
  rows: R[];
  next?: string;
}
export type Fetcher<R> = (token: string | undefined) => Promise<ListPage<R>>;

/** Runs one call of a stage; no `next` means the stage is done. */
export type Step<T> = (pos: Position) => Promise<{ items: T[]; next?: Position }>;

const at = (o: string | undefined, i: number, n?: string): Position => ({
  ...(o !== undefined ? { o } : {}),
  i,
  ...(n !== undefined ? { n } : {}),
});

export interface NestedOptions {
  /** Inner-list errors meaning "the outer item is gone" (e.g. 404): treated as an empty list. */
  isGone?: (err: unknown) => boolean;
}

/**
 * Holds the outer-page cache for nested stages. One per connector instance, so
 * walking the items of an outer page doesn't refetch that page for every item.
 */
export class Stages {
  private readonly cache = new Map<string, Promise<ListPage<unknown>>>();

  constructor(private readonly cacheSize = 32) {}

  async run<T>(stages: Step<T>[], cursor: string | undefined): Promise<Page<T>> {
    const c: Cursor = cursor ? decodeCursor(cursor) : { s: 0, ...START };
    const stage = stages[c.s];
    if (!stage) return { items: [] };
    const { items, next } = await stage(at(c.o, c.i, c.n));
    if (next) return { items, nextCursor: encodeCursor({ s: c.s, ...next }) };
    if (c.s + 1 < stages.length) return { items, nextCursor: encodeCursor({ s: c.s + 1, ...START }) };
    return { items };
  }

  /** A stage with no API call, e.g. fixed roles. */
  static fixed<T>(items: T[]): Step<T> {
    return async () => ({ items });
  }

  /** A plain paged list: one request per call. */
  flat<R, T>(fetch: Fetcher<R>, map: (row: R) => T[]): Step<T> {
    return async (pos) => {
      const { rows, next } = await fetch(pos.o);
      return { items: rows.flatMap(map), ...(next !== undefined ? { next: at(next, 0) } : {}) };
    };
  }

  /** One inner page per call, walking every item of every outer page. */
  nested<O, R, T>(
    cacheKey: string,
    outer: Fetcher<O>,
    inner: (item: O) => Fetcher<R>,
    map: (item: O, row: R) => T[],
    opts: NestedOptions = {},
  ): Step<T> {
    return async (pos) => {
      const page = await this.outerPage(cacheKey, outer, pos.o);
      const item = page.rows[pos.i];
      if (item === undefined) {
        return page.next !== undefined ? { items: [], next: at(page.next, 0) } : { items: [] };
      }

      let result: ListPage<R> = { rows: [] };
      try {
        result = await inner(item)(pos.n);
      } catch (err) {
        if (!opts.isGone?.(err)) throw err;
      }

      const items = result.rows.flatMap((r) => map(item, r));
      if (result.next !== undefined) return { items, next: at(pos.o, pos.i, result.next) };
      if (pos.i + 1 < page.rows.length) return { items, next: at(pos.o, pos.i + 1) };
      if (page.next !== undefined) return { items, next: at(page.next, 0) };
      return { items };
    };
  }

  private outerPage<O>(cacheKey: string, fetch: Fetcher<O>, token: string | undefined): Promise<ListPage<O>> {
    const key = `${cacheKey}#${token ?? ""}`;
    let hit = this.cache.get(key);
    if (!hit) {
      hit = fetch(token);
      hit.catch(() => this.cache.delete(key)); // don't cache failures
      this.cache.set(key, hit);
      if (this.cache.size > this.cacheSize) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
    }
    return hit as Promise<ListPage<O>>;
  }
}
