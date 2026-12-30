import { describe, expect, it } from "vitest";
import {
  NoalbsApiError,
  NoalbsClient,
  NoalbsSignedOutError,
  type FeedState,
  type LiveEvent,
} from "../src/index.js";
import { readSse } from "../src/sse.js";
import { json } from "./fake-server.js";

const ids = { workspace_id: "w1", switcher_id: "s1" };
const encoder = new TextEncoder();

function streamOf(chunks: string[], options: { keepOpen?: boolean } = {}): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (!options.keepOpen) controller.close();
    },
  });
}

function sse(chunks: string[], options?: { keepOpen?: boolean }): Response {
  return new Response(streamOf(chunks, options), {
    headers: { "content-type": "text/event-stream" },
  });
}

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const stats = (second: number) =>
  frame("stats", { at: `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`, servers: [] });

function setup(responses: (() => Response | Promise<Response>)[], signedOut = false) {
  const tokens: (string | null)[] = [];
  let token = 1;
  const api = new NoalbsClient({
    session: {
      async getAccessToken(options) {
        if (options?.rejected) {
          if (signedOut) throw new NoalbsSignedOutError();
          token++;
        }
        return `noalbs_at_${token}`;
      },
    },
    fetch: async (_input, init = {}) => {
      tokens.push(new Headers(init.headers).get("authorization"));
      const next = responses.shift();
      if (!next) return new Promise<Response>(() => {});
      return next();
    },
  });
  return { api, tokens };
}

function open(api: NoalbsClient) {
  const events: LiveEvent[] = [];
  const states: FeedState[] = [];
  let resolveClosed: (error: unknown) => void = () => {};
  const closed = new Promise<unknown>((resolve) => (resolveClosed = resolve));
  const feed = api.live(ids, {
    onEvent: (event) => events.push(event),
    onStateChange: (state) => states.push(state),
    onClose: (error) => resolveClosed(error),
    minReconnectDelayMs: 1,
    maxReconnectDelayMs: 4,
  });
  return { feed, events, states, closed };
}

async function until(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(condition()).toBe(true);
}

describe("readSse", () => {
  it("parses events split across chunks, comments, CRLF and multi-line data", async () => {
    const body = streamOf([
      ": keepalive\n\nevent: sta",
      'tus\ndata: {"a":1}\n\n',
      "data: one\r\ndata: two\r",
      "\n\r\nevent: ignored-without-data\n\n",
      "data:no-space\n\nevent: unfinished\ndata: x",
    ]);
    const messages = [];
    for await (const message of readSse(body)) messages.push(message);
    expect(messages).toEqual([
      { event: "status", data: '{"a":1}' },
      { event: "message", data: "one\ntwo" },
      { event: "message", data: "no-space" },
    ]);
  });

  it("fails when the stream goes silent", async () => {
    const read = async () => {
      for await (const _ of readSse(streamOf([": hi\n\n"], { keepOpen: true }), 20)) void _;
    };
    await expect(read()).rejects.toThrow("silent");
  });
});

describe("live feed", () => {
  it("delivers typed events and closes on request", async () => {
    const { api, tokens } = setup([
      () =>
        sse([frame("status", null), frame("belabox", null), stats(1), frame("unknown", {})], {
          keepOpen: true,
        }),
    ]);
    const { feed, events, states, closed } = open(api);
    await until(() => events.length === 3);
    expect(events.map((event) => event.type)).toEqual(["status", "belabox", "stats"]);
    expect(tokens).toEqual(["Bearer noalbs_at_1"]);
    expect(feed.state).toBe("open");
    feed.close();
    expect(await closed).toBeUndefined();
    expect(states).toEqual(["open", "closed"]);
  });

  it("reconnects after the stream ends and skips replayed stats", async () => {
    const { api } = setup([
      () => sse([stats(1), stats(2)]),
      () => Promise.reject(new TypeError("network down")),
      () => new Response("bad gateway", { status: 502 }),
      () => sse([stats(1), stats(2), stats(3)], { keepOpen: true }),
    ]);
    const { feed, events, states } = open(api);
    await until(() => events.length === 3);
    expect(events.map((event) => event.type === "stats" && event.data.at.slice(17, 19))).toEqual([
      "01",
      "02",
      "03",
    ]);
    expect(states).toEqual(["open", "reconnecting", "open"]);
    feed.close();
  });

  it("reconnects with a refreshed token after a 401", async () => {
    const { api, tokens } = setup([
      () => sse([frame("status", null)]),
      () => json(401, { error: { code: "invalid_token", message: "expired" } }),
      () => sse([frame("status", null)], { keepOpen: true }),
    ]);
    const { feed, events } = open(api);
    await until(() => events.length === 2);
    expect(tokens).toEqual(["Bearer noalbs_at_1", "Bearer noalbs_at_1", "Bearer noalbs_at_2"]);
    feed.close();
  });

  it("stops when the user has to authorize again", async () => {
    const { api } = setup(
      [
        () => sse([frame("status", null)]),
        () => json(401, { error: { code: "invalid_token", message: "revoked" } }),
      ],
      true,
    );
    const { feed, states, closed } = open(api);
    expect(await closed).toBeInstanceOf(NoalbsSignedOutError);
    expect(feed.state).toBe("closed");
    expect(states).toEqual(["open", "reconnecting", "closed"]);
  });

  it("stops when the grant no longer covers the switcher", async () => {
    const { api, tokens } = setup([
      () => json(403, { error: { code: "switcher_not_in_grant", message: "Not in grant" } }),
    ]);
    const error = await open(api).closed;
    expect(error).toBeInstanceOf(NoalbsApiError);
    expect(error).toMatchObject({ status: 403, code: "switcher_not_in_grant" });
    expect(tokens).toHaveLength(1);
  });

  it("waits for Retry-After when rate limited", async () => {
    const { api } = setup([
      () =>
        json(429, { error: { code: "rate_limited", message: "Slow down" } }, { "retry-after": "0.05" }),
      () => sse([frame("status", null)], { keepOpen: true }),
    ]);
    const started = Date.now();
    const { feed, events } = open(api);
    await until(() => events.length === 1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
    feed.close();
  });

  it("closes with the caller's signal", async () => {
    const { api } = setup([() => sse([frame("status", null)], { keepOpen: true })]);
    const controller = new AbortController();
    let closedWith: unknown = "open";
    const feed = api.audio(ids, {
      onEvent: () => {},
      onClose: (error) => (closedWith = error),
      signal: controller.signal,
    });
    await until(() => feed.state === "open");
    controller.abort();
    await until(() => feed.state === "closed");
    expect(closedWith).toBeUndefined();
  });
});
