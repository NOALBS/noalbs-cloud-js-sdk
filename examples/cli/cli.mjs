#!/usr/bin/env node
// A command-line tool: sign in through the browser with a loopback redirect, then read and
// control switchers. This is a public app: it has no client secret.
import { execFile } from "node:child_process";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import {
  NoalbsApiError,
  NoalbsClient,
  NoalbsSignedOutError,
  OAuthClient,
  Session,
} from "@noalbs/cloud-sdk";

const TOKEN_FILE = new URL(".tokens.json", import.meta.url);
const SCOPES = ["switchers:read", "switchers:control"];

const clientId = process.env.NOALBS_CLIENT_ID;
if (!clientId) fail("Set NOALBS_CLIENT_ID to the client ID of your public app.");

const oauth = new OAuthClient({ clientId, baseUrl: process.env.NOALBS_BASE_URL });
// Tokens are kept in a file only this user can read. Do not run two copies at once: each
// refresh replaces the refresh token, and reusing an old one revokes the grant.
const session = new Session(oauth, {
  store: {
    get: async () => JSON.parse(await readFile(TOKEN_FILE, "utf8").catch(() => "null")),
    async set(tokens) {
      if (!tokens) return rm(TOKEN_FILE, { force: true });
      await writeFile(TOKEN_FILE, JSON.stringify(tokens), { mode: 0o600 });
      await chmod(TOKEN_FILE, 0o600);
    },
  },
});
const api = new NoalbsClient({ session, baseUrl: oauth.baseUrl });

/**
 * Listens on a free loopback port, opens the consent page and waits for the redirect. Register
 * the redirect URI `http://127.0.0.1/callback`: the port may differ for loopback addresses.
 */
async function login() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const redirectUri = `http://127.0.0.1:${server.address().port}/callback`;
  const request = await oauth.createAuthorizationUrl({ scopes: SCOPES, redirectUri });

  const callback = new Promise((resolve) => {
    server.on("request", (req, res) => {
      const url = new URL(req.url, redirectUri);
      if (url.pathname !== "/callback") return res.writeHead(404).end();
      res.end("You can close this tab and return to the terminal.");
      resolve(url);
    });
  });

  console.log(`Open this page to sign in:\n\n  ${request.url}\n`);
  openBrowser(request.url);
  try {
    const code = oauth.parseCallback(await callback, request.state);
    await session.signIn({ code, codeVerifier: request.codeVerifier, redirectUri });
  } finally {
    server.close();
    server.closeAllConnections();
  }
  const grant = await session.grant();
  console.log(`Signed in. Scopes: ${grant.scopes.join(", ")}`);
}

function openBrowser(url) {
  const [command, ...args] =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", "", url.replaceAll("&", "^&")]
        : ["xdg-open", url];
  execFile(command, args, () => {});
}

async function listSwitchers() {
  const { workspace_id } = await session.grant();
  const switchers = await api.get("/workspaces/{workspace_id}/switchers", {
    path: { workspace_id },
  });
  return { workspace_id, switchers };
}

/** Finds a switcher by name or ID; with one switcher the name can be left out. */
async function findSwitcher(name) {
  const { workspace_id, switchers } = await listSwitchers();
  const matches = name
    ? switchers.filter((s) => s.id === name || s.name.toLowerCase() === name.toLowerCase())
    : switchers;
  if (matches.length !== 1) {
    fail(`Pick a switcher with --switcher: ${switchers.map((s) => s.name).join(", ") || "none"}`);
  }
  return { workspace_id, switcher_id: matches[0].id };
}

const commands = {
  login,
  async logout() {
    await session.signOut();
    console.log("Signed out and revoked the tokens.");
  },
  async status() {
    const { switchers } = await listSwitchers();
    for (const { name, status } of switchers) {
      const state = !status
        ? "not connected"
        : `${status.streaming ? "live" : "offline"}, scene: ${status.current_scene?.name ?? "-"}`;
      console.log(`${name}: ${state}`);
    }
  },
  async scenes({ switcher }) {
    const path = await findSwitcher(switcher);
    const { scenes, current_scene_name } = await api.get(
      "/workspaces/{workspace_id}/switchers/{switcher_id}/obs/scenes",
      { path },
    );
    for (const scene of scenes) {
      console.log(`${scene.name === current_scene_name ? "*" : " "} ${scene.name}`);
    }
  },
  async switch({ switcher, args: [sceneName] }) {
    if (!sceneName) fail("Usage: switch <scene> [--switcher <name>]");
    const path = await findSwitcher(switcher);
    const { scenes } = await api.get(
      "/workspaces/{workspace_id}/switchers/{switcher_id}/obs/scenes",
      { path },
    );
    const scene = scenes.find((s) => s.name.toLowerCase() === sceneName.toLowerCase());
    if (!scene?.uuid) fail(`No scene named "${sceneName}".`);
    await api.post("/workspaces/{workspace_id}/switchers/{switcher_id}/obs/scene", {
      path,
      body: { scene_uuid: scene.uuid },
    });
    console.log(`Switched to ${scene.name}.`);
  },
  async watch({ switcher }) {
    const ids = await findSwitcher(switcher);
    await new Promise((resolve, reject) => {
      const feed = api.live(ids, {
        onEvent(event) {
          if (event.type === "status") {
            const s = event.data;
            console.log(s ? `status: ${s.streaming ? "live" : "offline"}, scene: ${s.current_scene?.name ?? "-"}` : "status: not connected");
          } else if (event.type === "stats") {
            console.log(`bitrate: ${event.data.servers.map((s) => `${s.bitrate} kbps`).join(", ") || "-"}`);
          }
        },
        onStateChange: (state) => console.error(`[feed ${state}]`),
        onClose: (error) => (error ? reject(error) : resolve()),
      });
      process.once("SIGINT", () => feed.close());
    });
  },
};

function fail(message) {
  console.error(message);
  process.exit(1);
}

const argv = process.argv.slice(2);
const flag = argv.indexOf("--switcher");
const switcher = flag === -1 ? undefined : argv.splice(flag, 2)[1];
const [name, ...args] = argv;
const command = commands[name];
if (!command) fail(`Usage: node cli.mjs <${Object.keys(commands).join("|")}> [--switcher <name>]`);

try {
  await command({ switcher, args });
} catch (error) {
  if (error instanceof NoalbsSignedOutError) fail("Not signed in. Run: node cli.mjs login");
  if (error instanceof NoalbsApiError && error.code === "insufficient_scope") {
    fail("This grant lacks the scope for that. Run: node cli.mjs login");
  }
  fail(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
}
