import { describe, expect, test } from "vitest";
import { session } from "./fixtures";
import { $, button, find, tap, useWorkHarness, type WorkRequest } from "./helpers-work";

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
      expect(skeleton.querySelector("[data-leash-loader]")).toBeNull();
      expect(skeleton.classList.contains("animate-pulse")).toBe(true);
      expect(document.body.textContent).not.toContain(c.empty);

      held.release();
      await expect.poll(() => document.body.textContent).toContain(c.empty);
      expect($("[data-list-skeleton]")).toBeNull();
    });
  }

  test("a deep-linked routine waits for the snapshot before saying it no longer exists", async () => {
    const held = holdBack("/api/routines");
    h.mount({ handle: held.handle }, { hash: "#/routines/missing-routine" });
    const skeleton = await find('[data-routine-detail="missing-routine"] [data-list-skeleton]');
    expect(skeleton.querySelector("[data-leash-loader]")).toBeNull();
    expect(document.body.textContent).not.toContain("no longer exists");

    held.release();
    await expect.poll(() => document.body.textContent).toContain("This routine no longer exists.");
  });

  test("chat skeleton stays pulse-only while the Working row keeps its loader", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    h.mount(
      {
        sessions: [session("s1", { title: "Loading chat", cwd: "/work/demo", agent: "claude", status: "running" })],
        handle: (req) =>
          req.method === "GET" && req.path === "/api/sessions/s1" ? gate.then(() => undefined) : undefined,
      },
      { hash: "#/session/s1" },
    );
    const skeleton = await find('[data-session-chat="s1"] [aria-label="Loading session messages"]');
    expect(skeleton.querySelector("[data-leash-loader]")).toBeNull();
    expect(skeleton.classList.contains("animate-pulse")).toBe(true);
    expect($("[data-chat-working] [data-leash-loader]")).not.toBeNull();

    release();
    await expect.poll(() => $('[data-session-chat="s1"] [aria-label="Loading session messages"]')).toBeNull();
  });

  test("busy action buttons show the loader while the request is in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    h.mount(
      {
        prs: [],
        handle: (req) =>
          req.method === "POST" && req.path === "/api/prs/refresh"
            ? gate.then(() => ({ accepted: true, checked: [] }))
            : undefined,
      },
      { hash: "#/prs" },
    );
    const list = await find("[data-pr-list]");
    await expect.poll(() => !button("Refresh", list).disabled).toBe(true);
    tap(button("Refresh", list));

    await expect.poll(() => list.querySelector("header")?.textContent).toContain("Checking…");
    const checking = [...list.querySelectorAll("header button")].find((b) => b.textContent?.includes("Checking…"));
    expect(checking?.querySelector("[data-leash-loader]")).not.toBeNull();

    release();
    await expect.poll(() => button("Refresh", list).disabled).toBe(false);
    expect(button("Refresh", list).querySelector("[data-leash-loader]")).toBeNull();
  });
});
