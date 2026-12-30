import { describe, expect, it, vi } from "vitest";
import {
  NoalbsOAuthError,
  NoalbsSignedOutError,
  OAuthClient,
  Session,
  memoryStore,
  webStorageStore,
} from "../src/index.js";
import { FakeServer } from "./fake-server.js";

const REDIRECT = "http://127.0.0.1:5173/callback";

function setup(options: { confidential?: boolean } = {}) {
  const server = new FakeServer();
  if (options.confidential) server.clientSecret = "noalbs_cs_secret";
  const oauth = new OAuthClient({
    clientId: server.clientId,
    clientSecret: server.clientSecret,
    redirectUri: REDIRECT,
    fetch: server.fetch,
  });
  return { server, oauth };
}

async function signIn(server: FakeServer, oauth: OAuthClient, session: Session) {
  const request = await oauth.createAuthorizationUrl({ scopes: ["switchers:read"] });
  const challenge = new URL(request.url).searchParams.get("code_challenge") ?? "";
  const code = server.issueCode(challenge, REDIRECT);
  const callback = `${REDIRECT}?code=${code}&state=${request.state}`;
  return session.signIn({
    code: oauth.parseCallback(callback, request.state),
    codeVerifier: request.codeVerifier,
  });
}

describe("OAuthClient", () => {
  it("builds an authorize URL with an S256 challenge", async () => {
    const { oauth } = setup();
    const request = await oauth.createAuthorizationUrl({
      scopes: ["workspace:read", "switchers:read"],
    });
    const url = new URL(request.url);
    expect(url.origin + url.pathname).toBe("https://noalbs.com/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: "code",
      client_id: "noalbs_app_test",
      redirect_uri: REDIRECT,
      scope: "workspace:read switchers:read",
      state: request.state,
      code_challenge_method: "S256",
    });
    expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(request.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("matches the RFC 7636 challenge example", async () => {
    const { pkceChallenge } = await import("../src/pkce.js");
    expect(await pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("rejects a denied or mismatched callback", () => {
    const { oauth } = setup();
    expect(() => oauth.parseCallback("/callback?error=access_denied&state=s", "s")).toThrow(
      expect.objectContaining({ error: "access_denied" }),
    );
    expect(() => oauth.parseCallback("/callback?code=c&state=other", "s")).toThrow(
      expect.objectContaining({ error: "state_mismatch" }),
    );
    expect(oauth.parseCallback(new URLSearchParams("code=c&state=s"), "s")).toBe("c");
  });

  it("sends a public app's client_id in the body and a confidential app's secret as Basic", async () => {
    for (const confidential of [false, true]) {
      const { server, oauth } = setup({ confidential });
      await signIn(server, oauth, new Session(oauth));
      const { init } = server.requests[0]!;
      const headers = new Headers(init.headers);
      const body = new URLSearchParams(String(init.body));
      expect(headers.has("authorization")).toBe(confidential);
      expect(body.has("client_id")).toBe(!confidential);
      expect(body.has("client_secret")).toBe(false);
    }
  });

  it("surfaces token endpoint errors", async () => {
    const { oauth } = setup();
    const error = await oauth
      .exchangeCode({ code: "noalbs_ac_wrong", codeVerifier: "x" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NoalbsOAuthError);
    expect(error).toMatchObject({ error: "invalid_grant", status: 400 });
  });
});

describe("Session", () => {
  it("returns the stored token until it is about to expire", async () => {
    const { server, oauth } = setup();
    const session = new Session(oauth);
    const tokens = await signIn(server, oauth, session);
    expect(await session.getAccessToken()).toBe(tokens.accessToken);
    expect(server.refreshCalls).toBe(0);

    vi.useFakeTimers({ now: tokens.expiresAt - 30_000 });
    try {
      const next = await session.getAccessToken();
      expect(next).not.toBe(tokens.accessToken);
      expect(server.refreshCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs one refresh for concurrent callers and stores the rotated refresh token", async () => {
    const { server, oauth } = setup();
    const store = memoryStore();
    const session = new Session(oauth, { store });
    const first = await signIn(server, oauth, session);
    server.refreshDelayMs = 20;

    const results = await Promise.all(
      Array.from({ length: 5 }, () => session.getAccessToken({ rejected: first.accessToken })),
    );
    expect(new Set(results).size).toBe(1);
    expect(server.refreshCalls).toBe(1);
    expect(server.revoked).toBe(false);
    const stored = await store.get();
    expect(stored?.refreshToken).not.toBe(first.refreshToken);

    // A caller still holding the old rejected token gets the current one without a refresh.
    expect(await session.getAccessToken({ rejected: first.accessToken })).toBe(results[0]);
    expect(server.refreshCalls).toBe(1);
  });

  it("keeps a confidential app's refresh token", async () => {
    const { server, oauth } = setup({ confidential: true });
    const store = memoryStore();
    const session = new Session(oauth, { store });
    const first = await signIn(server, oauth, session);
    const next = await session.getAccessToken({ rejected: first.accessToken });
    expect(next).not.toBe(first.accessToken);
    expect((await store.get())?.refreshToken).toBe(first.refreshToken);
  });

  it("signs out when the refresh token is rejected", async () => {
    const { server, oauth } = setup();
    const onSignedOut = vi.fn();
    const session = new Session(oauth, { onSignedOut });
    const first = await signIn(server, oauth, session);
    server.revoked = true;

    await expect(session.getAccessToken({ rejected: first.accessToken })).rejects.toBeInstanceOf(
      NoalbsSignedOutError,
    );
    expect(onSignedOut).toHaveBeenCalledOnce();
    expect(await session.isSignedIn()).toBe(false);
    await expect(session.getAccessToken()).rejects.toBeInstanceOf(NoalbsSignedOutError);
  });

  it("keeps the tokens when a refresh fails for another reason", async () => {
    const { server, oauth } = setup();
    const session = new Session(oauth);
    const first = await signIn(server, oauth, session);
    const failing = new Session(
      new OAuthClient({
        clientId: server.clientId,
        fetch: async () => new Response("bad gateway", { status: 502 }),
      }),
      { store: session.store },
    );
    await expect(failing.getAccessToken({ rejected: first.accessToken })).rejects.toMatchObject({
      error: "server_error",
      status: 502,
    });
    expect(await session.isSignedIn()).toBe(true);
  });

  it("reads the grant and revokes on sign-out", async () => {
    const { server, oauth } = setup();
    const session = new Session(oauth);
    await signIn(server, oauth, session);
    expect(await session.grant()).toMatchObject({ workspace_id: "w1", all_switchers: true });
    await session.signOut();
    expect(server.revoked).toBe(true);
    expect(await session.isSignedIn()).toBe(false);
  });

  it("revokes the rotated token when signing out during a refresh", async () => {
    const { server, oauth } = setup();
    const store = memoryStore();
    const session = new Session(oauth, { store });
    const first = await signIn(server, oauth, session);
    server.refreshDelayMs = 100;

    const refreshing = session.getAccessToken({ rejected: first.accessToken });
    await vi.waitFor(() => expect(server.refreshCalls).toBe(1), { interval: 1 });
    const rotated = server.refreshToken;
    expect(rotated).not.toBe(first.refreshToken);

    await session.signOut();
    await expect(refreshing).rejects.toBeInstanceOf(NoalbsSignedOutError);
    expect(await store.get()).toBeNull();
    expect(server.revokedTokens).toEqual([rotated]);
    expect(server.revoked).toBe(true);
    await expect(session.getAccessToken()).rejects.toBeInstanceOf(NoalbsSignedOutError);
  });

  it("does not refresh after a sign-out has started", async () => {
    const { server, oauth } = setup();
    const store = memoryStore();
    const session = new Session(oauth, { store });
    const first = await signIn(server, oauth, session);

    const signingOut = session.signOut();
    await expect(session.getAccessToken({ rejected: first.accessToken })).rejects.toBeInstanceOf(
      NoalbsSignedOutError,
    );
    await signingOut;
    expect(server.refreshCalls).toBe(0);
    expect(server.revokedTokens).toEqual([first.refreshToken]);
    expect(await store.get()).toBeNull();
  });

  it("persists tokens in web storage", async () => {
    const items = new Map<string, string>();
    const storage = {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    };
    const { server, oauth } = setup();
    const tokens = await signIn(server, oauth, new Session(oauth, { store: webStorageStore(storage) }));
    const reloaded = new Session(oauth, { store: webStorageStore(storage) });
    expect(await reloaded.getAccessToken()).toBe(tokens.accessToken);
    await reloaded.signOut();
    expect(items.size).toBe(0);
  });
});
