// A read-only status page: sign in, list the switchers and follow their live feeds.
// This is a public app: it has no client secret, and the tokens live in this browser.
import {
  NoalbsClient,
  NoalbsOAuthError,
  NoalbsSignedOutError,
  OAuthClient,
  Session,
  webStorageStore,
  type AuthorizationRequest,
  type Feed,
  type Schemas,
} from "@noalbs/cloud-sdk";

const PENDING_KEY = "noalbs.pending";

const oauth = new OAuthClient({
  clientId: import.meta.env.VITE_NOALBS_CLIENT_ID,
  redirectUri: `${location.origin}/`,
  baseUrl: import.meta.env.VITE_NOALBS_BASE_URL,
});
const session = new Session(oauth, {
  store: webStorageStore(localStorage),
  onSignedOut: () => showSignedOut("Access ended. Sign in again to continue."),
});
const api = new NoalbsClient({ session, baseUrl: oauth.baseUrl });

const authButton = document.querySelector<HTMLButtonElement>("#auth")!;
const message = document.querySelector<HTMLParagraphElement>("#message")!;
const list = document.querySelector<HTMLElement>("#switchers")!;
let feeds: Feed[] = [];

async function signIn() {
  const request = await oauth.createAuthorizationUrl({ scopes: ["switchers:read"] });
  sessionStorage.setItem(PENDING_KEY, JSON.stringify(request));
  location.assign(request.url);
}

/** Finishes the sign-in when NOALBS Cloud has sent the user back with `?code=` or `?error=`. */
async function handleCallback() {
  const params = new URLSearchParams(location.search);
  if (!params.has("code") && !params.has("error")) return;
  const stored = sessionStorage.getItem(PENDING_KEY);
  sessionStorage.removeItem(PENDING_KEY);
  // Drop the code from the address bar and the history.
  history.replaceState(null, "", location.pathname);
  if (!stored) throw new Error("This sign-in was not started in this tab. Try again.");
  const pending = JSON.parse(stored) as AuthorizationRequest;
  const code = oauth.parseCallback(params, pending.state);
  await session.signIn({ code, codeVerifier: pending.codeVerifier });
}

async function showSwitchers() {
  authButton.textContent = "Sign out";
  authButton.onclick = async () => {
    await session.signOut();
    showSignedOut("Signed out.");
  };
  authButton.hidden = false;

  const { workspace_id } = await session.grant();
  const switchers = await api.get("/workspaces/{workspace_id}/switchers", {
    path: { workspace_id },
  });
  message.textContent = switchers.length ? "" : "This grant covers no switchers.";

  for (const switcher of switchers) {
    const card = document.createElement("article");
    list.append(card);
    let status = switcher.status ?? null;
    let bitrate: number | undefined;
    let connection = "connecting";
    const render = () => renderCard(card, switcher.name, status, bitrate, connection);
    render();

    feeds.push(
      api.live(
        { workspace_id, switcher_id: switcher.id },
        {
          onEvent(event) {
            if (event.type === "status") status = event.data;
            else if (event.type === "stats") {
              const active = event.data.servers.find((s) => s.server_id === status?.active_server_id);
              bitrate = (active ?? event.data.servers[0])?.bitrate;
            } else return;
            render();
          },
          onStateChange(state) {
            connection = state;
            render();
          },
          onClose(error) {
            if (error && !(error instanceof NoalbsSignedOutError)) {
              connection = `stopped: ${describe(error)}`;
              render();
            }
          },
        },
      ),
    );
  }
}

function renderCard(
  card: HTMLElement,
  name: string,
  status: Schemas["SwitcherStatus"] | null,
  bitrate: number | undefined,
  connection: string,
) {
  const rows: [string, string][] = status
    ? [
        ["OBS", status.obs_connected ? "connected" : "not connected"],
        ["Stream", status.streaming ? "live" : "offline"],
        ["Recording", status.recording ? "on" : "off"],
        ["Scene", status.current_scene?.name ?? "-"],
        ["Bitrate", bitrate === undefined ? "-" : `${bitrate} kbps`],
      ]
    : [["Status", "not connected"]];
  rows.push(["Live feed", connection]);

  const title = document.createElement("h2");
  title.textContent = name;
  const details = document.createElement("dl");
  for (const [label, value] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = value;
    details.append(dt, dd);
  }
  card.replaceChildren(title, details);
}

function showSignedOut(text: string, isError = false) {
  for (const feed of feeds) feed.close();
  feeds = [];
  list.replaceChildren();
  message.textContent = text;
  message.classList.toggle("error", isError);
  authButton.textContent = "Sign in with NOALBS Cloud";
  authButton.onclick = signIn;
  authButton.hidden = false;
}

function describe(error: unknown): string {
  if (error instanceof NoalbsOAuthError && error.error === "access_denied") {
    return "You declined the request.";
  }
  return error instanceof Error ? error.message : String(error);
}

try {
  await handleCallback();
  if (await session.isSignedIn()) await showSwitchers();
  else showSignedOut("Sign in to see your switchers.");
} catch (error) {
  if (!(error instanceof NoalbsSignedOutError)) showSignedOut(describe(error), true);
}
