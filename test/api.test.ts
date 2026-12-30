import { describe, expect, expectTypeOf, it } from "vitest";
import { NoalbsApiError, NoalbsClient, type Schemas } from "../src/index.js";
import { json } from "./fake-server.js";

const ids = { workspace_id: "w1", switcher_id: "s 1" };

function setup(responses: (() => Response)[]) {
  const calls: { url: string; init: RequestInit; token: string | null }[] = [];
  const rejected: (string | undefined)[] = [];
  let token = 1;
  const api = new NoalbsClient({
    session: {
      async getAccessToken(options) {
        rejected.push(options?.rejected);
        if (options?.rejected) token++;
        return `noalbs_at_${token}`;
      },
    },
    fetch: async (input, init = {}) => {
      calls.push({
        url: String(input),
        init,
        token: new Headers(init.headers).get("authorization"),
      });
      const next = responses.shift();
      if (!next) throw new Error("unexpected request");
      return next();
    },
  });
  return { api, calls, rejected };
}

describe("NoalbsClient", () => {
  it("sends the bearer token and returns typed JSON", async () => {
    const { api, calls } = setup([() => json(200, [{ id: "s1", name: "Main" }])]);
    const switchers = await api.get("/workspaces/{workspace_id}/switchers", {
      path: { workspace_id: "w1" },
    });
    expectTypeOf(switchers).toEqualTypeOf<Schemas["SwitcherSummaryDto"][]>();
    expect(switchers[0]?.name).toBe("Main");
    expect(calls[0]).toMatchObject({
      url: "https://noalbs.com/api/v1/workspaces/w1/switchers",
      token: "Bearer noalbs_at_1",
    });
  });

  it("returns only the saved switcher settings from each update", async () => {
    const triggers = { low: 1000, offline: 500 } satisfies Schemas["TriggersDto"];
    const scenes = { live: "5b851f33-83ed-43a5-9c3d-3029afbd12ef" } satisfies Schemas["ScenesDto"];
    const behaviour = {
      announce_raid: false,
      auto_stop_on_raid: false,
      auto_switch_notification: false,
      bitrate_switcher_enabled: true,
      dashboard_switch_notification: false,
      instantly_switch_on_recover: false,
      only_switch_when_streaming: true,
      record_while_streaming: false,
      recording_scene_ids: [],
      retry_attempts: 3,
      switch_to_live: true,
      switch_to_offline_on_raid: false,
      switch_to_starting: false,
    } satisfies Schemas["BehaviourDto"];
    const { api } = setup([() => json(200, triggers), () => json(200, scenes), () => json(200, behaviour)]);

    const savedTriggers = await api.put("/workspaces/{workspace_id}/switchers/{switcher_id}/triggers", {
      path: ids,
      body: triggers,
    });
    expectTypeOf(savedTriggers).toEqualTypeOf<Schemas["TriggersDto"]>();
    expect(savedTriggers).toEqual(triggers);

    const savedScenes = await api.put("/workspaces/{workspace_id}/switchers/{switcher_id}/scenes", {
      path: ids,
      body: scenes,
    });
    expectTypeOf(savedScenes).toEqualTypeOf<Schemas["ScenesDto"]>();
    expect(savedScenes).toEqual(scenes);

    const savedBehaviour = await api.put("/workspaces/{workspace_id}/switchers/{switcher_id}/behaviour", {
      path: ids,
      body: behaviour,
    });
    expectTypeOf(savedBehaviour).toEqualTypeOf<Schemas["BehaviourDto"]>();
    expect(savedBehaviour).toEqual(behaviour);
  });

  it("encodes path parameters, the query and the JSON body", async () => {
    const { api, calls } = setup([() => json(200, []), () => new Response(null, { status: 204 })]);
    await api.get("/workspaces/{workspace_id}/switchers/{switcher_id}/events", {
      path: ids,
      query: { limit: 10, before: undefined },
    });
    expect(calls[0]?.url).toBe("https://noalbs.com/api/v1/workspaces/w1/switchers/s%201/events?limit=10");

    const result = await api.post("/workspaces/{workspace_id}/switchers/{switcher_id}/obs/scene", {
      path: ids,
      body: { scene_uuid: "sc1" },
    });
    expectTypeOf(result).toEqualTypeOf<undefined>();
    expect(calls[1]?.init).toMatchObject({ method: "POST", body: '{"scene_uuid":"sc1"}' });
    expect(new Headers(calls[1]?.init.headers).get("content-type")).toBe("application/json");
  });

  it("rejects wrong paths, methods and bodies at compile time", () => {
    const { api } = setup([]);
    const check = () => {
      // @ts-expect-error unknown path
      void api.get("/workspaces/{workspace_id}/nope", { path: { workspace_id: "w1" } });
      // @ts-expect-error the scene endpoint has no GET
      void api.get("/workspaces/{workspace_id}/switchers/{switcher_id}/obs/scene", { path: ids });
      // @ts-expect-error missing body
      void api.post("/workspaces/{workspace_id}/switchers/{switcher_id}/obs/scene", { path: ids });
      void api.get("/workspaces/{workspace_id}/switchers/{switcher_id}", {
        // @ts-expect-error missing path parameter
        path: { workspace_id: "w1" },
      });
    };
    expect(check).toBeTypeOf("function");
  });

  it("refreshes once on 401 and retries", async () => {
    const unauthorized = () =>
      json(401, { error: { code: "invalid_token", message: "Invalid or expired access token" } });
    const { api, calls, rejected } = setup([unauthorized, () => json(200, [])]);
    await api.get("/workspaces/{workspace_id}/switchers", { path: { workspace_id: "w1" } });
    expect(calls.map((call) => call.token)).toEqual(["Bearer noalbs_at_1", "Bearer noalbs_at_2"]);
    expect(rejected).toEqual([undefined, "noalbs_at_1"]);

    const second = setup([unauthorized, unauthorized]);
    await expect(
      second.api.get("/workspaces/{workspace_id}/switchers", { path: { workspace_id: "w1" } }),
    ).rejects.toMatchObject({ status: 401, code: "invalid_token" });
    expect(second.calls).toHaveLength(2);
  });

  it("throws NoalbsApiError with the API's code and message", async () => {
    const { api } = setup([
      () => json(403, { error: { code: "insufficient_scope", message: "Missing scope" } }),
      () => new Response("<html>bad gateway</html>", { status: 502 }),
    ]);
    const request = () =>
      api.get("/workspaces/{workspace_id}/switchers", { path: { workspace_id: "w1" } });
    const error = await request().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NoalbsApiError);
    expect(error).toMatchObject({ status: 403, code: "insufficient_scope", message: "Missing scope" });
    await expect(request()).rejects.toMatchObject({ status: 502, code: "http_error" });
  });

  it("waits for Retry-After on 429, up to the retry limit", async () => {
    const limited = () =>
      json(429, { error: { code: "rate_limited", message: "Slow down" } }, { "retry-after": "0.01" });
    const { api, calls } = setup([limited, () => json(200, [])]);
    await api.get("/workspaces/{workspace_id}/switchers", { path: { workspace_id: "w1" } });
    expect(calls).toHaveLength(2);

    const second = setup([limited, limited, limited]);
    await expect(
      second.api.get("/workspaces/{workspace_id}/switchers", { path: { workspace_id: "w1" } }),
    ).rejects.toMatchObject({ status: 429, retryAfter: 0.01 });
    expect(second.calls).toHaveLength(3);
  });

  it("stops waiting when the request is aborted", async () => {
    const { api } = setup([
      () => json(429, { error: { code: "rate_limited", message: "Slow down" } }, { "retry-after": "60" }),
    ]);
    const controller = new AbortController();
    const pending = api.get("/workspaces/{workspace_id}/switchers", {
      path: { workspace_id: "w1" },
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error("stop")), 10);
    await expect(pending).rejects.toThrow("stop");
  });
});
