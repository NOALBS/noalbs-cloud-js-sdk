import { NoalbsOAuthError, retryAfterSeconds } from "./errors.js";
import { pkceChallenge, randomString } from "./pkce.js";

export const DEFAULT_BASE_URL = "https://noalbs.com";

export type Scope =
  | "workspace:read"
  | "switchers:read"
  | "switchers:control"
  | "stream-info:write"
  | "devices:control"
  | "switchers:manage"
  | "secrets:read";

export interface OAuthClientOptions {
  /** The app's `noalbs_app_...` client ID. */
  clientId: string;
  /**
   * Only for confidential apps, and only on a server. Never ship a client
   * secret in a browser, desktop or CLI app; register those as public apps.
   */
  clientSecret?: string;
  /** Default redirect URI for `createAuthorizationUrl` and `exchangeCode`. */
  redirectUri?: string;
  /** Defaults to `https://noalbs.com`. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  /** When the access token expires, in milliseconds since the Unix epoch. */
  expiresAt: number;
  scopes: string[];
}

export interface AuthorizationRequest {
  /** Send the user's browser here. */
  url: string;
  /** Keep until the callback and pass to `parseCallback`. */
  state: string;
  /** Keep until the callback and pass to `exchangeCode`. */
  codeVerifier: string;
  redirectUri: string;
}

/** The grant behind an access token, from `/api/oauth/validate`. */
export interface GrantInfo {
  workspace_id: string;
  all_switchers: boolean;
  switcher_ids: string[];
  /** The grant's scopes that the user's current workspace role still allows. */
  scopes: string[];
  expires_at: string;
  app: { id: string; client_id: string; name: string };
  user_id: string;
}

interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
}

/** The OAuth2 endpoints: authorization code with PKCE, refresh, revoke and validate. */
export class OAuthClient {
  readonly clientId: string;
  readonly baseUrl: string;
  readonly #clientSecret: string | undefined;
  readonly #redirectUri: string | undefined;
  readonly #fetch: typeof fetch;

  constructor(options: OAuthClientOptions) {
    this.clientId = options.clientId;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.#clientSecret = options.clientSecret;
    this.#redirectUri = options.redirectUri;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
  }

  /** Whether refresh tokens rotate (public apps) or stay the same (confidential apps). */
  get isPublic(): boolean {
    return this.#clientSecret === undefined;
  }

  /**
   * Starts a sign-in. Store `state` and `codeVerifier` (e.g. in `sessionStorage`
   * or a server-side session), then send the user to `url`.
   */
  async createAuthorizationUrl(options: {
    scopes: readonly Scope[];
    redirectUri?: string;
    state?: string;
  }): Promise<AuthorizationRequest> {
    const redirectUri = this.#requireRedirectUri(options.redirectUri);
    const state = options.state ?? randomString(16);
    const codeVerifier = randomString(32);
    const url = new URL(`${this.baseUrl}/oauth/authorize`);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: this.clientId,
      redirect_uri: redirectUri,
      scope: options.scopes.join(" "),
      state,
      code_challenge: await pkceChallenge(codeVerifier),
      code_challenge_method: "S256",
    }).toString();
    return { url: url.href, state, codeVerifier, redirectUri };
  }

  /**
   * Reads the authorization code from the callback URL (or its query string).
   * Throws `NoalbsOAuthError` when the user denied access or `state` doesn't match.
   */
  parseCallback(callback: string | URL | URLSearchParams, expectedState: string): string {
    const params =
      callback instanceof URLSearchParams
        ? callback
        : new URL(callback, "http://callback.invalid").searchParams;
    const error = params.get("error");
    if (error) {
      throw new NoalbsOAuthError(error, params.get("error_description") ?? undefined, undefined);
    }
    if (params.get("state") !== expectedState) {
      throw new NoalbsOAuthError("state_mismatch", "The callback state does not match", undefined);
    }
    const code = params.get("code");
    if (!code) {
      throw new NoalbsOAuthError("invalid_request", "The callback has no code", undefined);
    }
    return code;
  }

  /** Exchanges an authorization code for tokens. Codes are single use and last 60 seconds. */
  async exchangeCode(options: {
    code: string;
    codeVerifier: string;
    redirectUri?: string;
  }): Promise<TokenSet> {
    const response = await this.#post("/api/oauth/token", {
      grant_type: "authorization_code",
      code: options.code,
      code_verifier: options.codeVerifier,
      redirect_uri: this.#requireRedirectUri(options.redirectUri),
    });
    return toTokenSet((await response.json()) as TokenResponse, undefined);
  }

  /**
   * Gets a new access token. For a public app the refresh token rotates: store
   * the returned one at once, because using the old one again revokes the grant.
   * Prefer `Session`, which does this and never runs two refreshes at once.
   */
  async refresh(refreshToken: string): Promise<TokenSet> {
    const response = await this.#post("/api/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    return toTokenSet((await response.json()) as TokenResponse, refreshToken);
  }

  /** Revokes an access or refresh token. Revoking a refresh token also revokes its access tokens. */
  async revoke(token: string): Promise<void> {
    await this.#post("/api/oauth/revoke", { token });
  }

  /** Looks up the workspace, switchers and scopes an access token gives access to. */
  async validate(accessToken: string): Promise<GrantInfo> {
    const response = await this.#fetch(`${this.baseUrl}/api/oauth/validate`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) throw await oauthError(response);
    return (await response.json()) as GrantInfo;
  }

  #requireRedirectUri(redirectUri: string | undefined): string {
    const value = redirectUri ?? this.#redirectUri;
    if (!value) throw new TypeError("redirectUri is required");
    return value;
  }

  async #post(path: string, fields: Record<string, string>): Promise<Response> {
    const headers: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
    };
    const body = new URLSearchParams(fields);
    if (this.#clientSecret === undefined) {
      body.set("client_id", this.clientId);
    } else {
      headers.authorization = `Basic ${btoa(`${this.clientId}:${this.#clientSecret}`)}`;
    }
    const response = await this.#fetch(`${this.baseUrl}${path}`, { method: "POST", headers, body });
    if (!response.ok) throw await oauthError(response);
    return response;
  }
}

function toTokenSet(body: TokenResponse, previousRefreshToken: string | undefined): TokenSet {
  const refreshToken = body.refresh_token ?? previousRefreshToken;
  if (!refreshToken) {
    throw new NoalbsOAuthError("server_error", "The token response has no refresh token", 200);
  }
  return {
    accessToken: body.access_token,
    refreshToken,
    expiresAt: Date.now() + body.expires_in * 1000,
    scopes: body.scope ? body.scope.split(" ") : [],
  };
}

async function oauthError(response: Response): Promise<NoalbsOAuthError> {
  let body: { error?: unknown; error_description?: unknown } = {};
  try {
    body = (await response.json()) as typeof body;
  } catch {
    // Not JSON, e.g. an error page from a proxy.
  }
  return new NoalbsOAuthError(
    typeof body.error === "string" ? body.error : "server_error",
    typeof body.error_description === "string" ? body.error_description : undefined,
    response.status,
    retryAfterSeconds(response),
  );
}
