import { createSign } from "node:crypto";

/** The fields Attest needs from a Google service-account key file. */
export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface GoogleAuthOptions {
  key: ServiceAccountKey;
  /** Admin user to impersonate via domain-wide delegation; the Directory API requires one. */
  subject: string;
  scopes: string[];
  fetch?: typeof fetch;
  now?: () => number;
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");

/**
 * Service-account OAuth (JWT bearer grant, RFC 7523) with domain-wide delegation.
 * Written against node:crypto instead of pulling in googleapis: it's ~40 lines,
 * and keeps the dependency tree small.
 */
export class GoogleAuth {
  private token?: { value: string; expiresAt: number };
  private pending: Promise<string> | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly opts: GoogleAuthOptions) {
    this.fetchFn = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  /** Returns a valid access token, refreshing a minute before expiry; concurrent callers share one refresh. */
  async accessToken(): Promise<string> {
    if (this.token && this.now() < this.token.expiresAt - 60_000) return this.token.value;
    this.pending ??= this.refresh().finally(() => (this.pending = undefined));
    return this.pending;
  }

  /** Signed assertion; exported for tests. */
  assertion(): string {
    const tokenUri = this.opts.key.token_uri ?? "https://oauth2.googleapis.com/token";
    const iat = Math.floor(this.now() / 1000);
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = b64url(
      JSON.stringify({
        iss: this.opts.key.client_email,
        sub: this.opts.subject,
        scope: this.opts.scopes.join(" "),
        aud: tokenUri,
        iat,
        exp: iat + 3600,
      }),
    );
    const signature = createSign("RSA-SHA256").update(`${header}.${claims}`).sign(this.opts.key.private_key);
    return `${header}.${claims}.${b64url(signature)}`;
  }

  private async refresh(): Promise<string> {
    const tokenUri = this.opts.key.token_uri ?? "https://oauth2.googleapis.com/token";
    const res = await this.fetchFn(tokenUri, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: this.assertion(),
      }),
    });
    if (!res.ok) {
      // Usually: delegation not granted for these scopes, or the subject isn't an admin.
      throw new Error(`Google token exchange failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
    }
    const body = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: body.access_token, expiresAt: this.now() + body.expires_in * 1000 };
    return body.access_token;
  }
}
