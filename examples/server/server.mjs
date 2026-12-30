// A server-side web app (confidential app): the client secret and the tokens stay on the
// server, and the browser only holds an opaque session cookie.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import {
  NoalbsClient,
  NoalbsOAuthError,
  NoalbsSignedOutError,
  OAuthClient,
  Session,
  memoryStore,
} from "@noalbs/cloud-sdk";

const PORT = Number(process.env.PORT ?? 3000);
const ORIGIN = process.env.APP_ORIGIN ?? `http://127.0.0.1:${PORT}`;
const { NOALBS_CLIENT_ID, NOALBS_CLIENT_SECRET, NOALBS_BASE_URL } = process.env;
if (!NOALBS_CLIENT_ID || !NOALBS_CLIENT_SECRET) {
  console.error("Set NOALBS_CLIENT_ID and NOALBS_CLIENT_SECRET to those of your confidential app.");
  process.exit(1);
}

const oauth = new OAuthClient({
  clientId: NOALBS_CLIENT_ID,
  clientSecret: NOALBS_CLIENT_SECRET,
  redirectUri: `${ORIGIN}/callback`,
  baseUrl: NOALBS_BASE_URL,
});

// Kept in memory to keep the example short: everyone is signed out on restart. A real app
// stores the tokens in its database (implement `TokenStore`) and expires old sessions.
/** @type {Map<string, { pending?: import("@noalbs/cloud-sdk").AuthorizationRequest, session?: Session }>} */
const sessions = new Map();

function currentSession(req, res) {
  const id = /(?:^|;\s*)sid=([\w-]+)/.exec(req.headers.cookie ?? "")?.[1];
  if (id && sessions.has(id)) return sessions.get(id);
  const created = {};
  const newId = randomBytes(32).toString("base64url");
  sessions.set(newId, created);
  const secure = ORIGIN.startsWith("https:") ? "; Secure" : "";
  res.setHeader("set-cookie", `sid=${newId}; HttpOnly; SameSite=Lax; Path=/${secure}`);
  return created;
}

const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(res, status, body) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><meta charset="utf-8"><title>NOALBS Cloud server example</title>
<body style="font: 16px/1.5 system-ui; max-width: 40rem; margin: 3rem auto; padding: 0 1rem">${body}`);
}

const redirect = (res, location) => res.writeHead(303, { location }).end();

const routes = {
  async "GET /"(req, res, state) {
    if (!state.session) {
      return page(res, 200, `<h1>Switchers</h1><p><a href="/login">Sign in with NOALBS Cloud</a></p>`);
    }
    const api = new NoalbsClient({ session: state.session, baseUrl: oauth.baseUrl });
    const { workspace_id } = await state.session.grant();
    const switchers = await api.get("/workspaces/{workspace_id}/switchers", {
      path: { workspace_id },
    });
    const items = switchers.map(({ name, status }) => {
      const text = !status ? "not connected" : status.streaming ? "live" : "offline";
      return `<li><strong>${escapeHtml(name)}</strong>: ${text}</li>`;
    });
    page(
      res,
      200,
      `<h1>Switchers</h1><ul>${items.join("") || "<li>None in this grant.</li>"}</ul>
       <form method="post" action="/logout"><button>Sign out</button></form>`,
    );
  },

  async "GET /login"(req, res, state) {
    state.pending = await oauth.createAuthorizationUrl({ scopes: ["switchers:read"] });
    redirect(res, state.pending.url);
  },

  async "GET /callback"(req, res, state, url) {
    const pending = state.pending;
    state.pending = undefined;
    if (!pending) return page(res, 400, `<p>No sign-in in progress. <a href="/login">Try again</a></p>`);
    // The state check ties the callback to the browser session that started the sign-in.
    const code = oauth.parseCallback(url, pending.state);
    const session = new Session(oauth, {
      store: memoryStore(),
      onSignedOut: () => (state.session = undefined),
    });
    await session.signIn({ code, codeVerifier: pending.codeVerifier });
    state.session = session;
    redirect(res, "/");
  },

  async "POST /logout"(req, res, state) {
    // SameSite=Lax keeps other sites from sending this POST with the cookie.
    await state.session?.signOut();
    state.session = undefined;
    redirect(res, "/");
  },
};

createServer(async (req, res) => {
  const url = new URL(req.url, ORIGIN);
  const route = routes[`${req.method} ${url.pathname}`];
  if (!route) return page(res, 404, "<p>Not found</p>");
  const state = currentSession(req, res);
  try {
    await route(req, res, state, url);
  } catch (error) {
    if (error instanceof NoalbsSignedOutError) {
      state.session = undefined;
      return redirect(res, "/");
    }
    const denied = error instanceof NoalbsOAuthError && error.error === "access_denied";
    if (!denied) console.error(error);
    page(res, denied ? 403 : 500, `<p>${denied ? "You declined the request." : "Something went wrong."} <a href="/">Back</a></p>`);
  }
}).listen(PORT, "127.0.0.1", () => console.log(`Listening on ${ORIGIN}`));
