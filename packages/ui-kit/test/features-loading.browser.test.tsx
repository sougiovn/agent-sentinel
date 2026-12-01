import { describe, expect, test } from "vitest";
import { $, find, useWorkHarness, type WorkRequest } from "./helpers-work";

const h = useWorkHarness();

/** Holds back the answer to `path` until `release` runs, so the first snapshot stays in flight. */
function holdBack(path: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  return {
    release,
    handle: (req: WorkRequest) => (req.method === "GET" && req.path === path ? gate.then(() => undefined) : undefined),
  };
}

const CASES = [
  { name: "sessions", hash: undefined, path: "/api/sessions", label: "Loading sessions", empty: "No active sessions" },
  { name: "PRs", hash: "#/prs", path: "/api/prs", label: "Loading pull requests", empty: "No pull requests are watched" },
  { name: "tickets", hash: "#/tickets", path: "/api/tickets", label: "Loading tickets", empty: "No tickets here" },
  { name: "routines", hash: "#/routines", path: "/api/routines", label: "Loading routines", empty: "No routines in" },
  { name: "repos", hash: "#/repos", path: "/api/repos", label: "Loading repos", empty: "No git repositories found" },
];

describe("loading state", () => {
  for (const c of CASES) {
    test(`the ${c.name} list shows a skeleton, not the empty state, until the daemon answers`, async () => {
      const held = holdBack(c.path);
      h.mount({ handle: held.handle }, { hash: c.hash });
      const skeleton = await find(`[data-list-skeleton][aria-label="${c.label}"]`);
      expect(skeleton.getAttribute("role")).toBe("status");
      expect(document.body.textContent).not.toContain(c.empty);

      held.release();
      await expect.poll(() => document.body.textContent).toContain(c.empty);
      expect($("[data-list-skeleton]")).toBeNull();
    });
  }

  test("a deep-linked ticket waits for the snapshot before saying it is not tracked", async () => {
    const held = holdBack("/api/tickets");
    h.mount({ handle: held.handle }, { hash: "#/tickets/API-1" });
    await find('[data-ticket-detail="API-1"] [data-list-skeleton]');
    expect(document.body.textContent).not.toContain("no longer tracked");

    held.release();
    await expect.poll(() => document.body.textContent).toContain("This ticket is no longer tracked.");
  });
});
