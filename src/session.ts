import { NoalbsOAuthError, NoalbsSignedOutError } from "./errors.js";
import type { GrantInfo, OAuthClient, TokenSet } from "./oauth.js";

/** Where a `Session` keeps its tokens. Both methods may be async. */
export interface TokenStore {
  get(): TokenSet | null | Promise<TokenSet | null>;
  set(tokens: TokenSet | null): void | Promise<void>;
}

/** Keeps tokens in memory: gone on reload or restart. */
export function memoryStore(initial: TokenSet | null = null): TokenStore {
  let tokens = initial;
  return {
    get: () => tokens,
    set: (next) => {
      tokens = next;
    },
  };
}

/** Keeps tokens in `localStorage` or `sessionStorage`. */
export function webStorageStore(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  key = "noalbs.tokens",
): TokenStore {
  return {
    get: () => {
      const raw = storage.getItem(key);
      if (!raw) return null;
      try {
        return JSON.parse(raw) as TokenSet;
      } catch {
        return null;
      }
    },
    set: (tokens) => {
      if (tokens) storage.setItem(key, JSON.stringify(tokens));
      else storage.removeItem(key);
    },
  };
}

export interface SessionOptions {
  /** Defaults to `memoryStore()`. */
  store?: TokenStore;
  /** Refresh this long before the access token expires. Defaults to 60 seconds. */
  refreshSkewMs?: number;
  /** Called when the tokens are cleared because the user has to authorize again. */
  onSignedOut?: () => void;
}

/**
 * One user's sign-in: stores the tokens and refreshes the access token when
 * needed. Only one refresh runs at a time (across browser tabs too, where the
 * Web Locks API exists), which a public app needs: using a rotated refresh
 * token twice revokes the grant.
 */
export class Session {
  readonly oauth: OAuthClient;
  readonly store: TokenStore;
  readonly #refreshSkewMs: number;
  readonly #onSignedOut: (() => void) | undefined;
  #refreshing: Promise<TokenSet> | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #signOuts = 0;
  #unsavedRefreshToken: string | undefined;

  constructor(oauth: OAuthClient, options: SessionOptions = {}) {
    this.oauth = oauth;
    this.store = options.store ?? memoryStore();
    this.#refreshSkewMs = options.refreshSkewMs ?? 60_000;
    this.#onSignedOut = options.onSignedOut;
  }

  /** Completes a sign-in: exchanges the code and stores the tokens. */
  async signIn(options: {
    code: string;
    codeVerifier: string;
    redirectUri?: string;
  }): Promise<TokenSet> {
    const tokens = await this.oauth.exchangeCode(options);
    await this.store.set(tokens);
    return tokens;
  }

  async isSignedIn(): Promise<boolean> {
    return (await this.store.get()) !== null;
  }

  /**
   * A valid access token, refreshed first if it is about to expire. Pass
   * `rejected` with a token the API just answered `401` for, to force a refresh
   * unless another caller already replaced it.
   *
   * Throws `NoalbsSignedOutError` when the user has to authorize again.
   */
  async getAccessToken(options: { rejected?: string } = {}): Promise<string> {
    const tokens = await this.store.get();
    if (!tokens) throw new NoalbsSignedOutError();
    if (!this.#needsRefresh(tokens, options.rejected)) return tokens.accessToken;

    this.#refreshing ??= this.#refresh(options.rejected).finally(() => {
      this.#refreshing = undefined;
    });
    return (await this.#refreshing).accessToken;
  }

  /** The workspace, switchers and scopes the user granted. */
  async grant(): Promise<GrantInfo> {
    return this.oauth.validate(await this.getAccessToken());
  }

  /**
   * Revokes the grant's tokens and forgets them. Waits for a refresh that is
   * already running, so its rotated refresh token is the one revoked.
   */
  async signOut(): Promise<void> {
    this.#signOuts++;
    await this.#exclusive(async () => {
      const tokens = await this.store.get();
      const refreshToken = this.#unsavedRefreshToken ?? tokens?.refreshToken;
      this.#unsavedRefreshToken = undefined;
      await this.store.set(null);
      if (refreshToken) await this.oauth.revoke(refreshToken);
    });
  }

  #needsRefresh(tokens: TokenSet, rejected: string | undefined): boolean {
    return (
      tokens.accessToken === rejected || tokens.expiresAt - this.#refreshSkewMs <= Date.now()
    );
  }

  async #refresh(rejected: string | undefined): Promise<TokenSet> {
    const signOuts = this.#signOuts;
    return this.#exclusive(async () => {
      if (this.#signOuts !== signOuts) throw new NoalbsSignedOutError();
      // Another tab or process may have refreshed while we waited for the lock.
      const tokens = await this.store.get();
      if (!tokens) throw new NoalbsSignedOutError();
      if (!this.#needsRefresh(tokens, rejected)) return tokens;
      try {
        const next = await this.oauth.refresh(tokens.refreshToken);
        if (this.#signOuts !== signOuts) {
          // signOut() runs next and revokes this rotated token instead of the stale stored one.
          this.#unsavedRefreshToken = next.refreshToken;
          throw new NoalbsSignedOutError();
        }
        await this.store.set(next);
        return next;
      } catch (error) {
        if (error instanceof NoalbsOAuthError && error.error === "invalid_grant") {
          await this.store.set(null);
          this.#onSignedOut?.();
          throw new NoalbsSignedOutError("Access was revoked or expired", { cause: error });
        }
        throw error;
      }
    });
  }

  /** Runs refreshes and sign-outs one at a time, in this instance and across tabs. */
  #exclusive<T>(callback: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(() =>
      withLock(`noalbs.refresh.${this.oauth.clientId}`, callback),
    );
    this.#queue = run.catch(() => undefined);
    return run;
  }
}

interface LockManagerLike {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

function withLock<T>(name: string, callback: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks;
  return locks ? locks.request(name, callback) : callback();
}
