import { NoalbsApiError, retryAfterSeconds } from "./errors.js";
import type { components, paths } from "./generated/api.js";
import { openFeed, type AudioEvent, type Feed, type FeedOptions, type LiveEvent } from "./live.js";
import { DEFAULT_BASE_URL } from "./oauth.js";
import { sleep } from "./util.js";

/** The request and response shapes of the API, by schema name. */
export type Schemas = components["schemas"];

/** Where the client gets its access token. A `Session` is one. */
export interface AccessTokenSource {
  getAccessToken(options?: { rejected?: string }): Promise<string>;
}

export interface NoalbsClientOptions {
  session: AccessTokenSource;
  /** Defaults to `https://noalbs.com`. */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** How often a rate-limited (`429`) request is retried after its `Retry-After`. Defaults to 2. */
  maxRateLimitRetries?: number;
}

type Method = "get" | "post" | "put" | "patch" | "delete";

type Operation<P extends keyof paths, M extends Method> = NonNullable<paths[P][M]>;

/** The paths that support method `M`. */
export type PathsWith<M extends Method> = {
  [P in keyof paths]: [Operation<P, M>] extends [never] ? never : P;
}[keyof paths];

type Parameter<Op, K extends "path" | "query"> = Op extends { parameters: infer Ps }
  ? K extends keyof Ps
    ? NonNullable<Ps[K]>
    : never
  : never;

type JsonBody<Op> = Op extends { requestBody?: infer Body }
  ? [NonNullable<Body>] extends [never]
    ? never
    : NonNullable<Body> extends { content: { "application/json": infer T } }
      ? T
      : never
  : never;

type SuccessStatus = 200 | 201 | 202 | 204;

type JsonResponse<Op> = Op extends { responses: infer R }
  ? {
      [S in keyof R & SuccessStatus]: R[S] extends { content: { "application/json": infer T } }
        ? T
        : undefined;
    }[keyof R & SuccessStatus]
  : never;

export type RequestOptions<P extends keyof paths, M extends Method> = {
  path: Parameter<Operation<P, M>, "path">;
  signal?: AbortSignal;
} & ([Parameter<Operation<P, M>, "query">] extends [never]
  ? unknown
  : { query?: Parameter<Operation<P, M>, "query"> }) &
  ([JsonBody<Operation<P, M>>] extends [never] ? unknown : { body: JsonBody<Operation<P, M>> });

export type ResponseOf<P extends keyof paths, M extends Method> = JsonResponse<Operation<P, M>>;

interface UntypedOptions {
  path: Record<string, string | number>;
  query?: Record<string, unknown>;
  body?: unknown;
  signal?: AbortSignal;
}

/**
 * A typed client for the public API (`/api/v1`). Paths, parameters, bodies and responses are
 * checked against the OpenAPI spec:
 *
 * ```ts
 * const switchers = await api.get("/workspaces/{workspace_id}/switchers", {
 *   path: { workspace_id },
 * });
 * ```
 */
export class NoalbsClient {
  readonly baseUrl: string;
  readonly #session: AccessTokenSource;
  readonly #fetch: typeof fetch;
  readonly #maxRateLimitRetries: number;

  constructor(options: NoalbsClientOptions) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.#session = options.session;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#maxRateLimitRetries = options.maxRateLimitRetries ?? 2;
  }

  get<P extends PathsWith<"get">>(path: P, options: RequestOptions<P, "get">) {
    return this.#json<ResponseOf<P, "get">>("GET", path, options);
  }

  post<P extends PathsWith<"post">>(path: P, options: RequestOptions<P, "post">) {
    return this.#json<ResponseOf<P, "post">>("POST", path, options);
  }

  put<P extends PathsWith<"put">>(path: P, options: RequestOptions<P, "put">) {
    return this.#json<ResponseOf<P, "put">>("PUT", path, options);
  }

  patch<P extends PathsWith<"patch">>(path: P, options: RequestOptions<P, "patch">) {
    return this.#json<ResponseOf<P, "patch">>("PATCH", path, options);
  }

  delete<P extends PathsWith<"delete">>(path: P, options: RequestOptions<P, "delete">) {
    return this.#json<ResponseOf<P, "delete">>("DELETE", path, options);
  }

  /**
   * Opens a switcher's live feed (`switchers:read`): status, BELABOX and Moblin state, per-second
   * stats and activity. It stays open and reconnects by itself until `close()` is called or
   * access is gone.
   */
  live(ids: SwitcherIds, options: FeedOptions<LiveEvent>): Feed {
    return openFeed(this, `${switcherPath(ids)}/live`, "live", options);
  }

  /** Opens a switcher's live OBS audio feed (`switchers:read`): levels, mute and volume. */
  audio(ids: SwitcherIds, options: FeedOptions<AudioEvent>): Feed {
    return openFeed(this, `${switcherPath(ids)}/obs/audio/live`, "audio", options);
  }

  /**
   * Sends an authorized request to a path under `/api/v1` and returns the raw response. A `401`
   * is retried once with a refreshed token. Throws `NoalbsApiError` for any other error status.
   */
  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    let token = await this.#session.getAccessToken();
    for (let attempt = 0; ; attempt++) {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${token}`);
      const response = await this.#fetch(`${this.baseUrl}/api/v1${path}`, { ...init, headers });
      if (response.ok) return response;
      if (response.status === 401 && attempt === 0) {
        await response.body?.cancel();
        token = await this.#session.getAccessToken({ rejected: token });
        continue;
      }
      throw await apiError(response);
    }
  }

  async #json<T>(method: string, template: string, options: UntypedOptions): Promise<T> {
    const init: RequestInit = { method, signal: options.signal };
    if (options.body !== undefined) {
      init.headers = { "content-type": "application/json" };
      init.body = JSON.stringify(options.body);
    }
    const path = buildPath(template, options.path, options.query);
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await this.fetch(path, init);
        if (response.status === 204 || response.status === 202) return undefined as T;
        const text = await response.text();
        return (text ? JSON.parse(text) : undefined) as T;
      } catch (error) {
        const retryable =
          error instanceof NoalbsApiError &&
          error.status === 429 &&
          error.retryAfter !== undefined &&
          attempt < this.#maxRateLimitRetries;
        if (!retryable) throw error;
        await sleep(error.retryAfter * 1000, options.signal);
      }
    }
  }
}

export interface SwitcherIds {
  workspace_id: string;
  switcher_id: string;
}

function switcherPath(ids: SwitcherIds): string {
  return buildPath("/workspaces/{workspace_id}/switchers/{switcher_id}", { ...ids }, undefined);
}

function buildPath(
  template: string,
  params: Record<string, string | number>,
  query: Record<string, unknown> | undefined,
): string {
  const path = template.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = params[name];
    if (value === undefined || value === "") throw new TypeError(`Missing path parameter: ${name}`);
    return encodeURIComponent(value);
  });
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null) search.set(key, String(value));
  }
  return search.size ? `${path}?${search}` : path;
}

async function apiError(response: Response): Promise<NoalbsApiError> {
  let code = "http_error";
  let message = `HTTP ${response.status}`;
  try {
    const body = (await response.json()) as { error?: { code?: unknown; message?: unknown } };
    if (typeof body.error?.code === "string") code = body.error.code;
    if (typeof body.error?.message === "string") message = body.error.message;
  } catch {
    // Not a JSON error body, e.g. from a proxy.
  }
  return new NoalbsApiError(response.status, code, message, retryAfterSeconds(response));
}
