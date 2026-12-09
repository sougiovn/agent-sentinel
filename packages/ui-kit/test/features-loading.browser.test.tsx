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

  test("a deep-linked routine waits for the snapshot before saying it no longer exists", async () => {
    const held = holdBack("/api/routines");
    h.mount({ handle: held.handle }, { hash: "#/routines/missing-routine" });
    await find('[data-routine-detail="missing-routine"] [data-list-skeleton]');
    expect(document.body.textContent).not.toContain("no longer exists");

    held.release();
    await expect.poll(() => document.body.textContent).toContain("This routine no longer exists.");
  });
});
