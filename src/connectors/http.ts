import { TokenBucket, realClock, type Clock } from "../sync/tokenBucket.js";
import { RateLimitedError } from "./types.js";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    body: string,
  ) {
    super(`HTTP ${status} for ${url}: ${body.slice(0, 200)}`);
    this.name = "HttpError";
  }

  /** 4xx other than rate limits won't fix themselves; retrying wastes the API budget. */
  get retryable(): boolean {
    return this.status >= 500 || this.status === 408;
  }
}

export interface HttpClientOptions {
  baseUrl: string;
  headers: Record<string, string>;
  bucket: TokenBucket;
  fetch?: typeof fetch;
  clock?: Clock;
  /** Wait used when the API signals a rate limit without saying for how long. */
  defaultRetryAfterMs?: number;
  /** Returns the Authorization header value; called per request so tokens can refresh. */
  authorize?: () => Promise<string>;
  /** Provider-specific rate-limit signals in an error body (e.g. Google's 403 `rateLimitExceeded`). */
  isRateLimitBody?: (status: number, body: string) => boolean;
}

export interface JsonResponse<T> {
  data: T;
  headers: Headers;
}

/** Small JSON GET client: token bucket in front, provider rate limits mapped to RateLimitedError. */
export class HttpClient {
  private readonly fetchFn: typeof fetch;
  private readonly clock: Clock;

  constructor(private readonly opts: HttpClientOptions) {
    this.fetchFn = opts.fetch ?? fetch;
    this.clock = opts.clock ?? realClock;
  }

  async get<T>(path: string, query: Record<string, string | number> = {}): Promise<JsonResponse<T>> {
    const url = new URL(path, this.opts.baseUrl);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));

    await this.opts.bucket.acquire();
    const headers = this.opts.authorize
      ? { ...this.opts.headers, authorization: await this.opts.authorize() }
      : this.opts.headers;
    const res = await this.fetchFn(url, { headers });

    if (res.ok) return { data: (await res.json()) as T, headers: res.headers };

    const body = await res.text();
    const retryAfterMs =
      this.rateLimitWait(res) ??
      (this.opts.isRateLimitBody?.(res.status, body) ? (this.opts.defaultRetryAfterMs ?? 60_000) : undefined);
    if (retryAfterMs !== undefined) throw new RateLimitedError(retryAfterMs);
    throw new HttpError(res.status, url.pathname, body);
  }

  /**
   * GitHub-style signals: 429, or 403 with Retry-After / x-ratelimit-remaining: 0.
   * Returns undefined when the response is not a rate limit.
   */
  private rateLimitWait(res: Response): number | undefined {
    const retryAfter = res.headers.get("retry-after");
    const remaining = res.headers.get("x-ratelimit-remaining");
    const reset = res.headers.get("x-ratelimit-reset");
    const limited = res.status === 429 || (res.status === 403 && (retryAfter !== null || remaining === "0"));
    if (!limited) return undefined;

    if (retryAfter !== null && /^\d+$/.test(retryAfter)) return Number(retryAfter) * 1000;
    if (remaining === "0" && reset !== null) return Math.max(0, Number(reset) * 1000 - this.clock.now()) + 1000;
    return this.opts.defaultRetryAfterMs ?? 60_000;
  }
}

/** True if a GitHub-style Link header has a rel="next" entry. */
export function hasNextPage(headers: Headers): boolean {
  return /<[^>]+>;\s*rel="next"/.test(headers.get("link") ?? "");
}
