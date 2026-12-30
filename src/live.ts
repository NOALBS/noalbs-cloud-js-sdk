import type { NoalbsClient, Schemas } from "./api.js";
import { NoalbsApiError, NoalbsSignedOutError } from "./errors.js";
import { readSse } from "./sse.js";
import { sleep } from "./util.js";

/** An event of a switcher's live feed. `data` is `null` while nothing is connected. */
export type LiveEvent =
  | { type: "status"; data: Schemas["SwitcherStatus"] | null }
  | { type: "belabox"; data: Schemas["BelaboxStatus"] | null }
  | { type: "moblin"; data: Schemas["MoblinStatus"] | null }
  | { type: "stats"; data: Schemas["StatsSample"] }
  | { type: "event"; data: Schemas["SwitcherEvent"] };

/** An event of a switcher's OBS audio feed. */
export type AudioEvent = { type: "audio"; data: Schemas["AudioUpdate"] };

export type FeedState = "connecting" | "open" | "reconnecting" | "closed";

export interface FeedOptions<E> {
  onEvent(event: E): void;
  /** `reconnecting` means the feed dropped and is being reopened; no action is needed. */
  onStateChange?(state: FeedState): void;
  /**
   * Called once when the feed ends for good: without an argument after `close()`, otherwise with
   * the reason. `NoalbsSignedOutError` means the user has to authorize again; a `NoalbsApiError`
   * with status `403` or `404` means the grant no longer covers the switcher.
   */
  onClose?(error?: unknown): void;
  /** Closes the feed when aborted. */
  signal?: AbortSignal;
  /** Reconnect when nothing arrives for this long. The server sends a keepalive every 15 s. Defaults to 45 s. */
  idleTimeoutMs?: number;
  /** First and longest wait between reconnects. Defaults to 1 s and 30 s. */
  minReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
}

export interface Feed {
  readonly state: FeedState;
  close(): void;
}

const EVENT_TYPES = {
  live: ["status", "belabox", "moblin", "stats", "event"],
  audio: ["audio"],
} as const;

// A connection that lasted this long is considered healthy, which resets the backoff.
const HEALTHY_AFTER_MS = 30_000;

/**
 * Opens a feed with `fetch` (the browser's `EventSource` cannot send the access token) and keeps
 * it open: it reconnects with backoff when the connection drops, with a refreshed access token
 * when needed, and stops once access is gone.
 */
export function openFeed<E extends { type: string; data: unknown }>(
  client: NoalbsClient,
  path: string,
  kind: keyof typeof EVENT_TYPES,
  options: FeedOptions<E>,
): Feed {
  const controller = new AbortController();
  const types: readonly string[] = EVENT_TYPES[kind];
  const minDelay = options.minReconnectDelayMs ?? 1000;
  const maxDelay = options.maxReconnectDelayMs ?? 30_000;
  let state: FeedState = "connecting";
  let lastStatsAt = -Infinity;

  const setState = (next: FeedState) => {
    if (state === next) return;
    state = next;
    options.onStateChange?.(next);
  };

  const dispatch = (type: string, raw: string) => {
    if (!types.includes(type)) return;
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    if (type === "stats") {
      // The server replays the last two minutes on every connect; skip what was already seen.
      const at = Date.parse((data as Schemas["StatsSample"]).at);
      if (at <= lastStatsAt) return;
      lastStatsAt = at;
    }
    try {
      options.onEvent({ type, data } as E);
    } catch (error) {
      // Like an event listener: a throwing handler is reported, and the feed goes on.
      queueMicrotask(() => {
        throw error;
      });
    }
  };

  const run = async () => {
    let delay = minDelay;
    for (;;) {
      let openedAt: number | undefined;
      let wait: number | undefined;
      try {
        const response = await client.fetch(path, {
          headers: { accept: "text/event-stream" },
          signal: controller.signal,
        });
        if (!response.body) throw new Error("The live feed response has no body");
        openedAt = Date.now();
        setState("open");
        const idleTimeout = options.idleTimeoutMs ?? 45_000;
        for await (const message of readSse(response.body, idleTimeout, controller.signal)) {
          dispatch(message.event, message.data);
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (isFatal(error)) throw error;
        if (error instanceof NoalbsApiError && error.retryAfter) wait = error.retryAfter * 1000;
      }
      if (controller.signal.aborted) return;
      setState("reconnecting");
      if (openedAt !== undefined && Date.now() - openedAt >= HEALTHY_AFTER_MS) delay = minDelay;
      // Jitter keeps many clients from reconnecting at the same moment after a server restart.
      await sleep(wait ?? delay * (0.5 + Math.random() / 2), controller.signal);
      delay = Math.min(delay * 2, maxDelay);
    }
  };

  const abort = () => controller.abort();
  if (options.signal?.aborted) abort();
  else options.signal?.addEventListener("abort", abort, { once: true });

  // Start after the caller has the returned feed, so callbacks can use it.
  void Promise.resolve()
    .then(run)
    .then(
      () => undefined,
      (error: unknown) => (controller.signal.aborted ? undefined : { error }),
    )
    .then((failure) => {
      options.signal?.removeEventListener("abort", abort);
      setState("closed");
      if (failure) options.onClose?.(failure.error);
      else options.onClose?.();
    });

  return {
    get state() {
      return state;
    },
    close: abort,
  };
}

function isFatal(error: unknown): boolean {
  if (error instanceof NoalbsSignedOutError) return true;
  return error instanceof NoalbsApiError && [400, 401, 403, 404].includes(error.status);
}
