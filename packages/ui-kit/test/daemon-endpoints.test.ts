import { describe, expect, test } from "vitest";
import { createDaemonClient } from "../src/daemon/client";
import { createDaemonApi, ENDPOINTS, NON_JSON_ROUTES } from "../src/daemon/endpoints";
import { DAEMON_ROUTES } from "../src/daemon/generated/routes";

const key = ([method, path]: readonly [string, string]) => `${method} ${path}`;

describe("daemon endpoints", () => {
  const mapped = Object.values(ENDPOINTS).map(key);
  const served = new Set(DAEMON_ROUTES.map(key));

  test("every JSON route the daemon serves has a method", () => {
    const skipped = new Set(NON_JSON_ROUTES.map(key));
    const missing = DAEMON_ROUTES.map(key).filter((r) => !skipped.has(r) && !mapped.includes(r));
    expect(missing).toEqual([]);
    expect(NON_JSON_ROUTES.map(key).filter((r) => !served.has(r))).toEqual([]);
    expect(NON_JSON_ROUTES.filter(([, path]) => path.startsWith("/api/"))).toEqual([]);
  });

  test("every method targets a route the daemon serves", () => {
    expect(mapped.filter((r) => !served.has(r))).toEqual([]);
  });

  test("no two methods share a route", () => {
    const dupes = mapped.filter((r, i) => mapped.indexOf(r) !== i);
    expect(dupes).toEqual([]);
  });

  test("methods send the route's method, filled path, query and body", async () => {
    const seen: Array<[string, RequestInit]> = [];
    const fetch = (async (url: string, init: RequestInit) => {
      seen.push([url, init]);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const api = createDaemonApi(createDaemonClient(() => ({ baseUrl: "http://d", token: null }), { fetch }));

    await api.removeQueuedPrompt("s 1", "q/2");
    await api.resolvePrComment("o/r#3", { item: "c1", resolved: true });
    await api.sessionFileDiff("s1", "src/a.ts", { scope: "staged" });
    await api.checkPrs();

    expect(seen.map(([url, init]) => [init.method, url, init.body])).toEqual([
      ["DELETE", "http://d/api/sessions/s%201/queue/q%2F2", undefined],
      ["POST", "http://d/api/pr-resolve-comment?pr=o%2Fr%233", '{"item":"c1","resolved":true}'],
      ["GET", "http://d/api/sessions/s1/diff/file?scope=staged&path=src%2Fa.ts", undefined],
      ["POST", "http://d/api/prs/check", undefined],
    ]);
  });
});
