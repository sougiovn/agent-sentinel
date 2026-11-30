import { describe, expect, test } from "vitest";
import { createDaemonClient, DaemonError, fillPath } from "../src/daemon/client";
import { checkProtocol, PROTOCOL_VERSION } from "../src/daemon/version";

function fakeFetch(status: number, body: unknown, seen: Array<[string, RequestInit]>) {
  return (async (url: string, init: RequestInit) => {
    seen.push([url, init]);
    return new Response(body === undefined ? "" : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

describe("daemon client", () => {
  test("fills and encodes path parameters", () => {
    expect(fillPath("/api/sessions/{id}/queue/{queue_id}", { id: "a b", queue_id: "q/1" })).toBe(
      "/api/sessions/a%20b/queue/q%2F1",
    );
    expect(() => fillPath("/api/sessions/{id}", {})).toThrow(/missing path parameter "id"/);
  });

  test("sends the token as Bearer and ?token=, and JSON bodies", async () => {
    const seen: Array<[string, RequestInit]> = [];
    const client = createDaemonClient(() => ({ baseUrl: "http://127.0.0.1:4000/", token: "t0k" }), {
      fetch: fakeFetch(200, { ok: true }, seen),
    });
    await client.request("POST", "/api/sessions/{id}/prompt", { params: { id: "s1" }, body: { text: "hi" } });
    const [url, init] = seen[0]!;
    expect(url).toBe("http://127.0.0.1:4000/api/sessions/s1/prompt?token=t0k");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer t0k");
    expect(init.body).toBe('{"text":"hi"}');
  });

  test("relative targets use the base path", async () => {
    const seen: Array<[string, RequestInit]> = [];
    const client = createDaemonClient(() => ({ baseUrl: "", token: null }), {
      basePath: "/apps/sentinel/",
      fetch: fakeFetch(200, [], seen),
    });
    await client.request("GET", "/api/sessions");
    expect(seen[0]![0]).toBe("/apps/sentinel/api/sessions");
  });

  test("errors carry the status and the daemon's message, and 401 notifies", async () => {
    let unauthorized = 0;
    const client = createDaemonClient(() => ({ baseUrl: "http://x", token: null }), {
      fetch: fakeFetch(401, { error: "bad token" }, []),
      onUnauthorized: () => unauthorized++,
    });
    const err = (await client.request("GET", "/api/status").catch((e) => e)) as DaemonError;
    expect(err).toBeInstanceOf(DaemonError);
    expect(err.status).toBe(401);
    expect(err.message).toBe("bad token");
    expect(unauthorized).toBe(1);
  });

  test("websocket URLs follow the target", () => {
    const remote = createDaemonClient(() => ({ baseUrl: "https://h.ts.net", token: "t" }));
    expect(remote.wsUrl("/ws/terminals/{id}", { params: { id: "x" } })).toBe("wss://h.ts.net/ws/terminals/x?token=t");
  });

  test("routes the daemon doesn't serve don't typecheck", () => {
    const client = createDaemonClient(() => ({ baseUrl: "http://x", token: null }));
    // @ts-expect-error: no such route
    void (() => client.request("GET", "/api/nope"));
    // @ts-expect-error: /api/status is GET only
    void (() => client.request("DELETE", "/api/status"));
  });
});

describe("protocol version", () => {
  test("matching versions are compatible", () => {
    expect(checkProtocol({ protocol_version: PROTOCOL_VERSION })).toEqual({ ok: true });
  });

  test("older or missing daemon versions ask to update the daemon", () => {
    const r = checkProtocol({ protocol_version: undefined as unknown as number });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.hint).toMatch(/daemon is older/);
  });

  test("newer daemon asks to update the app", () => {
    const r = checkProtocol({ protocol_version: PROTOCOL_VERSION + 1 });
    if (!r.ok) expect(r.hint).toMatch(/app is older/);
    expect(r.ok).toBe(false);
  });
});
