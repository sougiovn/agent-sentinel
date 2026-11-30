import { describe, expect, test } from "vitest";
import { createDaemonConnection } from "../src/daemon/connection";

function recorder(status = 200) {
  const urls: string[] = [];
  const fetch = (async (url: string) => {
    urls.push(url);
    return new Response(status === 200 ? "[]" : JSON.stringify({ error: "nope" }), { status });
  }) as unknown as typeof globalThis.fetch;
  return { urls, fetch };
}

describe("daemon connection", () => {
  test("remote-host management goes to the local daemon, the rest to the active host", async () => {
    const { urls, fetch } = recorder();
    const conn = createDaemonConnection({
      basePath: "",
      localDaemon: async () => ({ baseUrl: "http://local", token: null }),
      fetch,
    });
    await conn.resolveLocal();
    conn.setActiveHost({ id: "r1", name: "Remote", baseUrl: "http://remote/", token: "rt" });

    await conn.api.listSessions();
    await conn.api.listRemotes();
    await conn.localApi.listSessions();
    expect(urls).toEqual(["http://remote/api/sessions?token=rt", "http://local/api/remotes", "http://local/api/sessions"]);
  });

  test("only the local daemon's 401 asks for a token", async () => {
    const { fetch } = recorder(401);
    let unauthorized = 0;
    const conn = createDaemonConnection({
      basePath: "",
      localDaemon: async () => ({ baseUrl: "http://local", token: null }),
      fetch,
    });
    conn.onUnauthorized(() => unauthorized++);
    await conn.resolveLocal();

    await conn.api.status().catch(() => {});
    expect(unauthorized).toBe(1);
    conn.setActiveHost({ id: "r1", name: "Remote", baseUrl: "http://remote", token: null });
    await conn.api.status().catch(() => {});
    expect(unauthorized).toBe(1);
  });

  test("setToken stores it through the platform and re-resolves the local daemon", async () => {
    let stored: string | null = null;
    const conn = createDaemonConnection({
      basePath: "",
      localDaemon: async () => ({ baseUrl: "", token: stored }),
      setToken: (t) => {
        stored = t;
      },
    });
    await conn.resolveLocal();
    expect(conn.localTarget().token).toBeNull();
    await conn.setToken("abc");
    expect(conn.localTarget().token).toBe("abc");
  });
});
