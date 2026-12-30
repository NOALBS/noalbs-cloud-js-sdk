/** An in-memory stand-in for the NOALBS Cloud OAuth2 endpoints, used as `fetch`. */
export class FakeServer {
  readonly clientId = "noalbs_app_test";
  clientSecret: string | undefined;
  accessTtlSeconds = 14_400;
  refreshDelayMs = 0;
  refreshCalls = 0;
  revoked = false;
  readonly revokedTokens: string[] = [];
  readonly requests: { url: URL; init: RequestInit }[] = [];
  #counter = 0;
  #code: { code: string; challenge: string; redirectUri: string } | undefined;
  #refreshToken: string | undefined;
  readonly #usedRefreshTokens = new Set<string>();
  readonly accessTokens = new Set<string>();

  issueCode(challenge: string, redirectUri: string): string {
    this.#code = { code: `noalbs_ac_${++this.#counter}`, challenge, redirectUri };
    return this.#code.code;
  }

  get refreshToken(): string | undefined {
    return this.#refreshToken;
  }

  expireAccessTokens(): void {
    this.accessTokens.clear();
  }

  readonly fetch: typeof fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    this.requests.push({ url, init });
    const headers = new Headers(init.headers);
    if (url.pathname === "/api/oauth/validate") {
      const token = headers.get("authorization")?.replace("Bearer ", "");
      if (!token || !this.accessTokens.has(token)) return oauthError(401, "invalid_token");
      return json(200, {
        workspace_id: "w1",
        all_switchers: true,
        switcher_ids: [],
        scopes: ["switchers:read"],
        expires_at: new Date().toISOString(),
        app: { id: "a1", client_id: this.clientId, name: "Test" },
        user_id: "u1",
      });
    }

    const body = new URLSearchParams(String(init.body));
    const basic = headers.get("authorization");
    if (this.clientSecret === undefined) {
      if (basic || body.get("client_id") !== this.clientId) return oauthError(400, "invalid_client");
    } else if (basic !== `Basic ${btoa(`${this.clientId}:${this.clientSecret}`)}`) {
      return oauthError(401, "invalid_client");
    }

    if (url.pathname === "/api/oauth/revoke") {
      this.revokedTokens.push(body.get("token") ?? "");
      if (body.get("token") === this.#refreshToken) this.#revokeAll();
      return new Response(null, { status: 200 });
    }
    if (url.pathname !== "/api/oauth/token") return new Response(null, { status: 404 });

    if (body.get("grant_type") === "authorization_code") {
      const pending = this.#code;
      this.#code = undefined;
      const { pkceChallenge } = await import("../src/pkce.js");
      if (
        !pending ||
        body.get("code") !== pending.code ||
        body.get("redirect_uri") !== pending.redirectUri ||
        (await pkceChallenge(body.get("code_verifier") ?? "")) !== pending.challenge
      ) {
        return oauthError(400, "invalid_grant");
      }
      this.revoked = false;
      this.#refreshToken = `noalbs_rt_${++this.#counter}`;
      return json(200, { ...this.#access(), refresh_token: this.#refreshToken });
    }

    if (body.get("grant_type") === "refresh_token") {
      this.refreshCalls++;
      const presented = body.get("refresh_token") ?? "";
      if (this.#usedRefreshTokens.has(presented)) this.#revokeAll();
      if (this.revoked || presented !== this.#refreshToken) {
        return oauthError(400, "invalid_grant", "Invalid, expired or revoked grant credentials");
      }
      let response: Response;
      if (this.clientSecret !== undefined) {
        response = json(200, this.#access());
      } else {
        this.#usedRefreshTokens.add(presented);
        this.#refreshToken = `noalbs_rt_${++this.#counter}`;
        response = json(200, { ...this.#access(), refresh_token: this.#refreshToken });
      }
      // The server has already rotated the token; only the response is late.
      if (this.refreshDelayMs) await new Promise((r) => setTimeout(r, this.refreshDelayMs));
      return response;
    }
    return oauthError(400, "unsupported_grant_type");
  };

  #access() {
    const token = `noalbs_at_${++this.#counter}`;
    this.accessTokens.add(token);
    return {
      access_token: token,
      token_type: "Bearer",
      expires_in: this.accessTtlSeconds,
      scope: "switchers:read",
    };
  }

  #revokeAll(): void {
    this.revoked = true;
    this.#refreshToken = undefined;
    this.accessTokens.clear();
  }
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function oauthError(status: number, error: string, description?: string): Response {
  return json(status, { error, error_description: description });
}
