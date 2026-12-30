# Examples

Three small apps that use the SDK. Each needs an app registered in your NOALBS Cloud
account settings ([how to register](https://docs.noalbs.com/developers/register-an-app/)).

| Example | App type | Redirect URI to register | Shows |
| --- | --- | --- | --- |
| [`browser`](browser) | Public | `http://127.0.0.1:5173/` | Sign-in in the browser, a status page with live feeds |
| [`cli`](cli) | Public | `http://127.0.0.1/callback` | Loopback sign-in, a token file, switching scenes |
| [`server`](server) | Confidential | `http://127.0.0.1:3000/callback` | Client secret and tokens kept on the server |

Build the SDK once first, from the repository root:

```sh
pnpm install
pnpm build
```

Set `NOALBS_BASE_URL` (`VITE_NOALBS_BASE_URL` for the browser example) to use a self-hosted or
local NOALBS Cloud instead of `https://noalbs.com`.

## Browser

```sh
cd examples/browser
cp .env.example .env   # fill in the client ID
pnpm dev               # http://127.0.0.1:5173/
```

Open it on `127.0.0.1`, not `localhost`: NOALBS Cloud only accepts loopback IP addresses as
`http` redirect URIs.

## CLI

```sh
cd examples/cli
export NOALBS_CLIENT_ID=noalbs_app_...
node cli.mjs login
node cli.mjs status
node cli.mjs scenes
node cli.mjs switch "Live"
node cli.mjs watch     # live feed, Ctrl+C to stop
node cli.mjs logout
```

Add `--switcher <name>` when the grant covers more than one switcher. The tokens are stored in
`examples/cli/.tokens.json`.

## Server

```sh
cd examples/server
export NOALBS_CLIENT_ID=noalbs_app_...
export NOALBS_CLIENT_SECRET=noalbs_cs_...
node server.mjs        # http://127.0.0.1:3000/
```
