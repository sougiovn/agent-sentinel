import { describe, expect, test, vi } from "vitest";
import type { RepoView } from "../src/daemon/generated/protocol";
import { prHash } from "../src/app/route-selection";
import { filterRepos } from "../src/features/repos/ReposView";
import { $, $$, button, detail, expectLayout, find, prEntry, repoEntry, routineEntry, routineItemRow, tap, typeInto, useWorkHarness, wide, worktree } from "./helpers-work";

const h = useWorkHarness();

const PR = "github.com/acme/api#12";
const VIEW: RepoView = {
  roots: ["/work"],
  repos: [
    repoEntry("/work/api", [
      worktree("/work/api", { branch: "main", main: true }),
      worktree("/work/api-wt/retries", { branch: "feat/retries", prs: [PR], items: ["API-1"] }),
    ], { remote: "git@github.com:acme/api.git" }),
    repoEntry("/work/web", [worktree("/work/web", { branch: "main", main: true, locked: true })]),
  ],
};

const paths = () => $$("[data-repo-list] [data-repo-path]").map((r) => r.dataset.repoPath);
const detailFor = (path: string) => find(`[data-split-detail] [data-repo-detail="${CSS.escape(path)}"]`);
const repoHash = (path: string) => `#/repos/${encodeURIComponent(path)}`;

describe("repo helpers", () => {
  test("the filter matches paths, remotes, branches, PRs and tickets", () => {
    const match = (q: string) => filterRepos(VIEW.repos, q).map((r) => r.path);
    expect(match("")).toEqual(["/work/api", "/work/web"]);
    expect(match("web")).toEqual(["/work/web"]);
    expect(match("retries")).toEqual(["/work/api"]);
    expect(match("api-1")).toEqual(["/work/api"]);
    expect(match("acme/api.git")).toEqual(["/work/api"]);
  });
});

describe("repos view", () => {
  test("lists repos with their linked PRs and tickets, and filters them", async () => {
    h.mount({ repoView: VIEW }, { hash: "#/repos" });
    await vi.waitFor(() => expect(paths()).toEqual(["/work/api", "/work/web"]));
    const api = $('[data-repo-path="/work/api"]')!;
    expect(api.textContent).toContain("2 wt");
    expect(api.textContent).toContain("1 PR");
    expect(api.textContent).toContain("1 item");

    typeInto($('[data-repo-list] input[type="search"]') as HTMLInputElement, "web");
    await vi.waitFor(() => expect(paths()).toEqual(["/work/web"]));
    typeInto($('[data-repo-list] input[type="search"]') as HTMLInputElement, "nothing-matches");
    await vi.waitFor(() => expect($("[data-repo-list]")!.textContent).toContain("No repos match"));
  });

  test("rescan fetches the repos again", async () => {
    h.mount({ repoView: VIEW }, { hash: "#/repos" });
    await vi.waitFor(() => expect(paths()).toHaveLength(2));
    const before = h.sent("GET", "/api/repos").length;
    tap(button("Rescan"));
    await vi.waitFor(() => expect(h.sent("GET", "/api/repos").length).toBe(before + 1));
  });

  test(wide() ? "selecting a repo shows its worktrees beside the list" : "selecting a repo pushes its worktrees", async () => {
    h.mount({ repoView: VIEW }, { hash: "#/repos" });
    await vi.waitFor(() => expect(paths()).toHaveLength(2));
    tap($('[data-repo-path="/work/api"]')!);
    const pane = await detailFor("/work/api");
    expect(location.hash).toBe(repoHash("/work/api"));
    expectLayout("[data-repo-list]");
    expect($$("[data-worktree]", pane).map((w) => w.dataset.worktree)).toEqual(["/work/api", "/work/api-wt/retries"]);
    expect(pane.textContent).toContain("git@github.com:acme/api.git");
    if (!wide()) {
      tap($('button[aria-label="Back"]', pane)!);
      await vi.waitFor(() => expect(detail()).toBeNull());
      expect(location.hash).toBe("#/repos");
    }
  });

  test("a worktree's PR and item chips open them", async () => {
    h.mount(
      {
        repoView: VIEW,
        prs: [prEntry(PR)],
        routines: [routineEntry("jira-tickets", { items: [routineItemRow("jira-tickets", "API-1")] })],
      },
      { hash: repoHash("/work/api") },
    );
    const wt = await find('[data-worktree="/work/api-wt/retries"]', await detailFor("/work/api"));
    tap($(`[data-pr-link="${CSS.escape(PR)}"]`, wt)!);
    await find(`[data-split-detail] [data-pr-detail="${CSS.escape(PR)}"]`);
    expect(location.hash).toBe(prHash(PR));

    location.hash = repoHash("/work/api");
    const again = await find('[data-worktree="/work/api-wt/retries"]', await detailFor("/work/api"));
    tap($('[data-routine-item-link="API-1"]', again)!);
    await find('[data-split-detail] [data-routine-detail="jira-tickets"]');
    expect(location.hash).toBe("#/routines/jira-tickets");
  });

  test("+ Session opens the new-session overlay in the worktree", async () => {
    h.mount({ repoView: VIEW }, { hash: repoHash("/work/api") });
    const wt = await find('[data-worktree="/work/api-wt/retries"]', await detailFor("/work/api"));
    tap(button("Session", wt));
    const form = await find("[data-new-session]");
    expect(($("#new-session-cwd", form) as HTMLInputElement).value).toBe("/work/api-wt/retries");
  });

  test("Diff shows the worktree's git diff", async () => {
    h.mount(
      {
        repoView: VIEW,
        handle: (req) => (req.path === "/api/git/diff" ? { files: [], scope: "working" } : undefined),
      },
      { hash: repoHash("/work/api") },
    );
    const wt = await find('[data-worktree="/work/api-wt/retries"]', await detailFor("/work/api"));
    tap(button("Diff", wt));
    await find(wide() ? '[data-overlay="dialog"]' : '[data-overlay="sheet"]');
    await vi.waitFor(() => expect(h.sent("GET", "/api/git/diff")).toHaveLength(1));
    expect(h.sent("GET", "/api/git/diff")[0]!.query).toMatchObject({ cwd: "/work/api-wt/retries" });
  });

  test("+ Shell starts a terminal in the worktree", async () => {
    h.mount(
      {
        repoView: VIEW,
        handle: (req) =>
          req.method === "POST" && req.path === "/api/terminals"
            ? { id: "t1", cwd: "/work/api-wt/retries", title: "shell", cols: 80, rows: 24, running: true, created_at_ms: 0 }
            : undefined,
      },
      { hash: repoHash("/work/api") },
    );
    const wt = await find('[data-worktree="/work/api-wt/retries"]', await detailFor("/work/api"));
    tap(button("Shell", wt));
    await vi.waitFor(() => expect(h.sent("POST", "/api/terminals")).toHaveLength(1));
    expect(h.sent("POST", "/api/terminals")[0]!.body).toEqual({ cwd: "/work/api-wt/retries", title: "shell · feat/retries" });
  });
});
