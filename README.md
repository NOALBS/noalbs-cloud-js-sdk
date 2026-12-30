# NOALBS Cloud JavaScript SDK

TypeScript SDK for the [NOALBS Cloud](https://noalbs.com) OAuth2 API. It runs in browsers and
Node 20+ and has no runtime dependencies.

```sh
npm install @noalbs/cloud-sdk
```

> Version 0.x: the API may still change.

See the [developer docs](https://docs.noalbs.com/developers/overview/) for how to register an app,
the scopes, and the API reference.

Runnable apps are in [`examples/`](examples): a browser status page, a command-line tool and a
server-side web app.

## Sign in

NOALBS Cloud uses the OAuth2 authorization code flow with PKCE. Register a **public** app for
browser, desktop and CLI apps, and a **confidential** app only when the tokens stay on your server.

```ts
import { OAuthClient, Session, webStorageStore } from "@noalbs/cloud-sdk";

const oauth = new OAuthClient({
  clientId: "noalbs_app_...",
  redirectUri: `${location.origin}/callback`,
});
const session = new Session(oauth, { store: webStorageStore(localStorage) });

// 1. Send the user to NOALBS Cloud.
const request = await oauth.createAuthorizationUrl({ scopes: ["switchers:read"] });
sessionStorage.setItem("noalbs.pending", JSON.stringify(request));
location.assign(request.url);

// 2. On the callback page, finish the sign-in.
const pending = JSON.parse(sessionStorage.getItem("noalbs.pending")!);
const code = oauth.parseCallback(location.href, pending.state);
await session.signIn({ code, codeVerifier: pending.codeVerifier });

// 3. Use the grant.
const grant = await session.grant(); // workspace_id, switcher_ids, scopes
const accessToken = await session.getAccessToken(); // refreshed when needed
```

A confidential app passes `clientSecret` as well. Never put a client secret in a browser, desktop
or CLI app.

### Tokens

`Session` stores the tokens in a `TokenStore` and refreshes the access token shortly before it
expires. Built in are `memoryStore()` and `webStorageStore(storage)`; implement `get` and `set`
yourself for a database or a file.

For a public app every refresh returns a new refresh token, and using an old one again revokes the
grant. `Session` therefore runs one refresh at a time, also across browser tabs. Two separate
processes sharing one token file are not coordinated; give each its own sign-in.

When the user has to authorize again (the grant was revoked, or the refresh token expired after 90
days without use), `getAccessToken()` throws `NoalbsSignedOutError` and `onSignedOut` is called.

## Call the API

`NoalbsClient` takes the paths from the [API reference](https://docs.noalbs.com/developers/api/)
and checks parameters, request bodies and responses against the OpenAPI spec.

```ts
import { NoalbsApiError, NoalbsClient } from "@noalbs/cloud-sdk";

const api = new NoalbsClient({ session });
const { workspace_id } = await session.grant();

const switchers = await api.get("/workspaces/{workspace_id}/switchers", {
  path: { workspace_id },
});

try {
  await api.post("/workspaces/{workspace_id}/switchers/{switcher_id}/obs/scene", {
    path: { workspace_id, switcher_id: switchers[0].id },
    body: { scene_uuid },
  });
} catch (error) {
  if (error instanceof NoalbsApiError && error.code === "insufficient_scope") {
    // Ask the user to authorize again with `switchers:control`.
  }
}
```

The client sends the access token, refreshes it once when the API answers `401`, and waits for
`Retry-After` when rate limited (twice by default, then it throws). Other error responses throw
`NoalbsApiError` with the API's `status`, `code` and `message`. The schema types are exported as
`Schemas`, e.g. `Schemas["SwitcherSummaryDto"]`.

## Live feed

The live endpoints are server-sent events, but the browser's `EventSource` cannot send an access
token, so the SDK reads them with `fetch`.

```ts
const feed = api.live(
  { workspace_id, switcher_id },
  {
    onEvent(event) {
      if (event.type === "status") render(event.data); // SwitcherStatus | null
      if (event.type === "stats") plot(event.data.servers); // once a second
    },
    onStateChange(state) {
      // "open", "reconnecting" or "closed"
    },
    onClose(error) {
      if (error instanceof NoalbsSignedOutError) showSignIn();
    },
  },
);

feed.close();
```

`api.live` sends `status`, `belabox`, `moblin`, `stats` and `event`; `api.audio` sends `audio`
(levels, mute and volume). Both need `switchers:read`.

A feed stays open after its access token expires. When the connection drops, the SDK reconnects
with backoff, refreshes the token when the API asks for it, and skips the stats samples the server
replays on connect. It stops, and calls `onClose` with the reason, when the user has to authorize
again (`NoalbsSignedOutError`) or the grant no longer covers the switcher (`NoalbsApiError` with
status `403` or `404`).

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm gen   # regenerate src/generated/api.ts from the live OpenAPI spec
```

## Releasing

1. Set the new `version` in `package.json` and merge that to `main`.
2. Tag the commit and push the tag: `git tag v0.2.0 && git push origin v0.2.0`.
3. The Release workflow builds, tests and stages the version on npm.
4. Approve it on npmjs.com under **Staged Packages**. It is not public before that.

The workflow needs no npm token: the package's trusted publisher on npmjs.com is this repository's
`release.yml`, which may only stage. Versions released this way carry a provenance statement.
