import { describe, expect, test, vi } from "vitest";
import type { PrListEntry, WatchPrResult } from "../src/daemon/generated/protocol";
import { filterMyPrs, filterPrs, groupPrsByRepo, watchRefs } from "../src/features/prs/grouping";
import { itemIdFromLink, prHash } from "../src/app/route-selection";
import { parseDeepLink } from "../src/app/deep-link";
import { agentCatalog, session } from "./fixtures";
import {
  $,
  $$,
  button,
  choose,
  detail,
  expectLayout,
  find,
  humanComment,
  myPr,
  prEntry,
  prEvent,
  tap,
  routineEntry,
  routineItemRow,
  toggle,
  typeInto,
  useWorkHarness,
  wide,
} from "./helpers-work";

const h = useWorkHarness();

const API_12 = "github.com/acme/api#12";
const API_7 = "github.com/acme/api#7";
const WEB_3 = "github.com/acme/web#3";

const PRS: PrListEntry[] = [
  prEntry(WEB_3, { title: "Web tweak", last_status: "needs_fix", session_paused: true }),
  prEntry(API_7, { title: "Older API fix", mergeable: "CONFLICTING", session_id: "s2" }),
  prEntry(API_12, { title: "API feature", human_open: 2 }),
];

const SESSIONS = [
  session("s1", { title: "API work", cwd: "/work/api", agent: "claude", updated_at_ms: 2 }),
  session("s2", { title: "Older", cwd: "/work/api", agent: "codex", updated_at_ms: 1 }),
];

const rowFor = (id: string) => $(`[data-pr-list] [data-pr-id="${CSS.escape(id)}"]`);
const detailFor = (id: string) => find(`[data-split-detail] [data-pr-detail="${CSS.escape(id)}"]`);

describe("pr helpers", () => {
  test("groups by repo, newest PR first", () => {
    const groups = groupPrsByRepo(PRS);
    expect(groups.map((g) => g.repo)).toEqual(["acme/api", "acme/web"]);
    expect(groups[0]!.items.map((p) => p.id)).toEqual([API_12, API_7]);
  });

  test("filters watched PRs by title, repo, number and id, ignoring case", () => {
    const ids = (q: string) => filterPrs(PRS, q).map((p) => p.id);
    expect(ids("")).toEqual([WEB_3, API_7, API_12]);
    expect(ids("  web TWEAK ")).toEqual([WEB_3]);
    expect(ids("acme/api")).toEqual([API_7, API_12]);
    expect(ids("#12")).toEqual([API_12]);
    expect(ids(WEB_3)).toEqual([WEB_3]);
    expect(ids("nothing")).toEqual([]);
  });

  test("merges picked and pasted refs without duplicates", () => {
    expect(watchRefs(["a"], "a, b\n c ,")).toEqual(["a", "b", "c"]);
  });

  test("filters my PRs by repo, number and title", () => {
    const list = [myPr("acme", "api", 1), myPr("acme", "web", 22, { title: "Fix login" })];
    expect(filterMyPrs(list, "#22").map((p) => p.number)).toEqual([22]);
    expect(filterMyPrs(list, "login").map((p) => p.number)).toEqual([22]);
    expect(filterMyPrs(list, "acme/api").map((p) => p.number)).toEqual([1]);
  });

  test("PR ids round-trip through the hash, encoded or not", () => {
    expect(itemIdFromLink(parseDeepLink(prHash(API_12)), "prs")).toBe(API_12);
    expect(itemIdFromLink(parseDeepLink("#/prs"), "prs")).toBeNull();
    expect(itemIdFromLink(parseDeepLink("#/tickets/X-1"), "prs")).toBeUndefined();
  });
});

describe("prs view", () => {
  test("lists watched PRs by repo with status badges", async () => {
    h.mount({ sessions: SESSIONS, prs: PRS }, { hash: "#/prs" });
    await vi.waitFor(() => expect($$("[data-pr-list] [data-pr-id]")).toHaveLength(3));

    expect($$("[data-pr-group]").map((g) => g.dataset.prGroup)).toEqual(["acme/api", "acme/web"]);
    expect(rowFor(API_12)!.textContent).toContain("2 comments");
    expect(rowFor(API_7)!.textContent).toContain("merge conflict");
    expect(rowFor(WEB_3)!.textContent).toContain("paused");
    expect(rowFor(WEB_3)!.textContent).toContain("needs_fix");
    // The nav item badges the open human comments.
    expect($('[data-view="prs"]')!.textContent).toContain("2");
  });

  test("the search box filters the list and says when nothing matches", async () => {
    h.mount({ sessions: SESSIONS, prs: PRS }, { hash: "#/prs" });
    await vi.waitFor(() => expect($$("[data-pr-list] [data-pr-id]")).toHaveLength(3));
    const search = $('[data-pr-list] input[aria-label="Filter PRs"]') as HTMLInputElement;

    typeInto(search, "acme/web");
    expect($$("[data-pr-list] [data-pr-id]").map((r) => r.dataset.prId)).toEqual([WEB_3]);
    expect($$("[data-pr-group]").map((g) => g.dataset.prGroup)).toEqual(["acme/web"]);

    typeInto(search, "no such pr");
    expect($$("[data-pr-list] [data-pr-id]")).toHaveLength(0);
    expect($("[data-pr-list]")!.textContent).toContain("No PRs match");
    expect($("[data-pr-list]")!.textContent).not.toContain("No pull requests are watched");

    typeInto(search, "");
    expect($$("[data-pr-list] [data-pr-id]")).toHaveLength(3);
  });

  test(wide() ? "selecting a PR shows it beside the list" : "selecting a PR pushes its detail", async () => {
    h.mount({ sessions: SESSIONS, prs: PRS }, { hash: "#/prs" });
    await vi.waitFor(() => expect(rowFor(API_12)).not.toBeNull());

    tap(rowFor(API_12)!);
    const pane = await detailFor(API_12);
    expect(location.hash).toBe(prHash(API_12));
    expectLayout("[data-pr-list]");
    expect(pane.textContent).toContain("API feature");

    if (!wide()) {
      tap($('button[aria-label="Back"]', pane)!);
      await vi.waitFor(() => expect(detail()).toBeNull());
      expect(location.hash).toBe("#/prs");
      expect($('[data-nav="tabs"]')?.hidden).toBe(false);
    }
  });

  test("a deep link opens the PR with its comments and history, also after the app started", async () => {
    h.mount(
      {
        sessions: SESSIONS,
        prs: PRS,
        comments: { [API_12]: [humanComment(API_12, "c1"), humanComment(API_12, "c2", { gh_resolved: true })] },
        history: { [API_12]: [prEvent(API_12, 1, "checked", { ok: true }), prEvent(API_12, 2, "needs_fix")] },
      },
      { hash: prHash(API_12) },
    );
    const pane = await detailFor(API_12);
    await vi.waitFor(() => expect($$("[data-pr-comment]", pane)).toHaveLength(2));
    expect(h.sent("GET", "/api/pr-comments").at(-1)!.query).toEqual({ pr: API_12 });

    toggle($('input[type="checkbox"]', $("header", pane)!) as HTMLInputElement);
    await vi.waitFor(() => expect($$("[data-pr-comment]", pane).map((c) => c.dataset.prComment)).toEqual(["c1"]));

    tap($('[data-pr-tab="history"]', pane)!);
    await vi.waitFor(() => expect($$("[data-pr-event]", pane)).toHaveLength(2));
    expect(pane.textContent).toContain("needs_fix");

    location.hash = prHash(WEB_3);
    await detailFor(WEB_3);
  });

  test("a PR that is not watched says so", async () => {
    h.mount({ sessions: SESSIONS, prs: PRS }, { hash: prHash("github.com/acme/gone#1") });
    const pane = await detailFor("github.com/acme/gone#1");
    expect(pane.textContent).toContain("not watched");
  });

  test("check now, pause watching and resume call the daemon with the PR", async () => {
    const data = { sessions: SESSIONS, prs: PRS.map((p) => ({ ...p })) };
    h.mount(data, { hash: prHash(API_12) });
    const pane = await detailFor(API_12);
    await vi.waitFor(() => expect(button("Check now", pane).disabled).toBe(false));

    tap(button("Check now", pane));
    await vi.waitFor(() => expect(h.sent("POST", "/api/prs/check")).toHaveLength(1));
    expect(h.sent("POST", "/api/prs/check")[0]!.query).toEqual({ pr: API_12 });

    tap(button("Pause watching", pane));
    await vi.waitFor(() => expect(h.sent("DELETE", "/api/prs")).toHaveLength(1));
    expect(h.sent("DELETE", "/api/prs")[0]!.query).toEqual({ pr: API_12 });
    await vi.waitFor(() => expect(pane.textContent).toContain("Paused"));
    expect(pane.textContent).toContain("Last known status");
    await vi.waitFor(() => expect(button("Resume", pane)).not.toBeNull());

    tap(button("Resume", pane));
    await vi.waitFor(() => expect(h.sent("POST", "/api/prs/resume")).toHaveLength(1));
    expect(h.sent("POST", "/api/prs/resume")[0]!.body).toEqual({ pr_id: API_12 });
    await vi.waitFor(() => expect(button("Pause watching", pane)).not.toBeNull());
  });

  test("scope pills filter PRs by lifecycle and watch state", async () => {
    const data = {
      sessions: SESSIONS,
      prs: [
        prEntry(API_12, { title: "Active", pr_lifecycle: "open", watch_paused: false }),
        prEntry(API_7, { title: "Paused", pr_lifecycle: "open", watch_paused: true }),
        prEntry(WEB_3, { title: "Merged", pr_lifecycle: "merged", watch_paused: true }),
      ],
    };
    h.mount(data, { hash: "#/prs" });
    await vi.waitFor(() => expect($$("[data-pr-list] [data-pr-id]")).toHaveLength(1));
    expect($$("[data-pr-list] [data-pr-id]").map((r) => r.dataset.prId)).toEqual([API_12]);

    tap($('[data-pr-scope="paused"]')!);
    await vi.waitFor(() => expect($$("[data-pr-list] [data-pr-id]").map((r) => r.dataset.prId)).toEqual([API_7]));
    expect(rowFor(API_7)!.textContent).toContain("Paused");

    tap($('[data-pr-scope="closed"]')!);
    await vi.waitFor(() => expect($$("[data-pr-list] [data-pr-id]").map((r) => r.dataset.prId)).toEqual([WEB_3]));
    expect(rowFor(WEB_3)!.textContent).toContain("Merged");

    tap($('[data-pr-scope="all"]')!);
    await vi.waitFor(() => expect($$("[data-pr-list] [data-pr-id]")).toHaveLength(3));
  });

  test("refresh reports a cooldown", async () => {
    h.mount({
      sessions: SESSIONS,
      prs: PRS,
      handle: (req) =>
        req.path === "/api/prs/refresh" ? { accepted: false, error: "Too soon.", retry_after_sec: 30, checked: [] } : undefined,
    }, { hash: "#/prs" });
    await vi.waitFor(() => expect(rowFor(API_12)).not.toBeNull());
    tap(button("Refresh", $("[data-pr-list]")!));
    await vi.waitFor(() => expect($('[data-pr-list] [data-notice="warning"]')?.textContent).toContain("Too soon. Retry in 30s."));
    expect(h.sent("POST", "/api/prs/refresh")).toHaveLength(1);
  });

  test("a comment's draft is saved, its reply copied and the comment resolved", async () => {
    h.mount(
      {
        sessions: SESSIONS,
        prs: PRS,
        comments: { [API_12]: [humanComment(API_12, "c1", { draft_reply: "Fixed in abc", draft_by: "claude", draft_at: Date.now() })] },
      },
      { hash: prHash(API_12) },
    );
    const pane = await detailFor(API_12);
    const card = await find('[data-pr-comment="c1"]', pane);
    expect(card.textContent).toContain("by claude");

    tap(button("Copy reply", card));
    await vi.waitFor(() => expect(h.copied).toEqual(["Fixed in abc"]));

    typeInto($('[data-draft-field="summary"]', card) as HTMLInputElement, "Rename the flag");
    typeInto($('[data-draft-field="reply"]', card) as HTMLTextAreaElement, "Renamed it");
    tap(button("Save draft", card));
    await vi.waitFor(() => expect(h.sent("POST", "/api/pr-draft")).toHaveLength(1));
    expect(h.sent("POST", "/api/pr-draft")[0]!.body).toEqual({
      pr: API_12,
      item: "c1",
      summary: "Rename the flag",
      change: null,
      reply: "Renamed it",
      by: "user",
    });

    tap(button("Mark resolved", card));
    await vi.waitFor(() => expect(h.sent("POST", "/api/pr-resolve-comment")).toHaveLength(1));
    const resolve = h.sent("POST", "/api/pr-resolve-comment")[0]!;
    expect(resolve.query).toEqual({ pr: API_12 });
    expect(resolve.body).toEqual({ item: "c1", resolved: true });
  });

  test("open on GitHub goes through the platform", async () => {
    h.mount({ sessions: SESSIONS, prs: PRS }, { hash: prHash(API_12) });
    const pane = await detailFor(API_12);
    const link = [...pane.querySelectorAll("a")].find((a) => a.textContent?.includes("Open on GitHub"))!;
    tap(link);
    expect(h.opened).toEqual([PRS[2]!.url]);
  });

  test("a refused open on GitHub shows an error instead of doing nothing", async () => {
    h.mount(
      { sessions: SESSIONS, prs: PRS },
      { hash: prHash(API_12), platform: { openExternal: async () => Promise.reject(new Error("not allowed by scope")) } },
    );
    const pane = await detailFor(API_12);
    const link = [...pane.querySelectorAll("a")].find((a) => a.textContent?.includes("Open on GitHub"))!;
    tap(link);
    await vi.waitFor(() => expect(document.querySelector('[data-toast="error"]')?.textContent).toContain("not allowed by scope"));
  });

  test("the linked session and routine item chips navigate", async () => {
    h.mount(
      {
        sessions: SESSIONS,
        prs: PRS,
        routines: [routineEntry("jira-tickets", { items: [routineItemRow("jira-tickets", "API-9", { pr_id: API_12 })] })],
      },
      { hash: prHash(API_12) },
    );
    const pane = await detailFor(API_12);
    await find('[data-routine-item-link="API-9"]', pane);
    tap($('[data-session-link="s1"]', pane)!);
    await find('[data-split-detail] [data-session-chat="s1"]');
    expect(location.hash).toBe("#/session/s1");

    location.hash = prHash(API_12);
    tap(await find('[data-routine-item-link="API-9"]', await detailFor(API_12)));
    await find('[data-split-detail] [data-routine-detail="jira-tickets"]');
    expect(location.hash).toBe("#/routines/jira-tickets");
  });
});

describe("watch overlay", () => {
  test("posts the picked PRs with every option and opens the first watched PR", async () => {
    const newId = "github.com/acme/api#40";
    const data = {
      sessions: SESSIONS,
      prs: [...PRS],
      myPrs: [myPr("acme", "api", 40), myPr("acme", "api", 12, { watched: true })],
      catalogs: [agentCatalog("codex", { "gpt-5": ["low", "high"], "gpt-5-mini": ["low"] }, { modes: [{ value: "read-only", name: "Read Only" }, { value: "auto", name: "Auto" }], default_mode: "auto" })],
      handle: (req: { method: string; path: string }) => {
        if (req.method !== "POST" || req.path !== "/api/prs/watch") return undefined;
        data.prs = [...PRS, prEntry(newId, { title: "Fresh PR" })];
        return [{ input: "x", ok: true, pr_id: newId, session_id: "s9" }] satisfies WatchPrResult[];
      },
    };
    h.mount(data, { hash: "#/prs" });
    await vi.waitFor(() => expect(rowFor(API_12)).not.toBeNull());

    tap(button("Watch", $("[data-pr-list]")!));
    const form = await find("[data-watch-pr]");
    expect($(wide() ? '[data-overlay="dialog"]' : '[data-overlay="sheet"]')).not.toBeNull();
    await vi.waitFor(() => expect($$("[data-my-pr]", form)).toHaveLength(2));
    // Defaults: Claude in the home folder.
    expect($('[data-watch-agent][aria-pressed="true"]', form)?.dataset.watchAgent).toBe("claude");
    // Every agent choice carries its logo.
    for (const choice of $$("[data-watch-agent]", form)) {
      expect($(`img[data-agent-icon="${choice.dataset.watchAgent}"]`, choice)).not.toBeNull();
    }
    expect(($("#watch-pr-cwd", form) as HTMLInputElement).value).toBe("~");
    expect(($('[data-my-pr="github.com/acme/api#12"] input', form) as HTMLInputElement).disabled).toBe(true);

    toggle($(`[data-my-pr="${CSS.escape(newId)}"] input`, form) as HTMLInputElement);
    typeInto($("#watch-pr-refs", form) as HTMLInputElement, "acme/web#5");
    tap($('[data-watch-agent="codex"]', form)!);
    typeInto($("#watch-pr-cwd", form) as HTMLInputElement, "/work/api");
    // Codex's own models and levels, not Claude's.
    const model = $("#watch-pr-model", form) as HTMLSelectElement;
    expect([...model.options].map((o) => o.value)).toEqual(["", "gpt-5", "gpt-5-mini"]);
    choose(model, "gpt-5");
    const effort = $("#watch-pr-effort", form) as HTMLSelectElement;
    expect([...effort.options].map((o) => o.value)).toEqual(["", "low", "high"]);
    choose(effort, "high");
    // The agent's own permission modes, "Default" naming the one it starts in.
    const mode = $("#watch-pr-mode", form) as HTMLSelectElement;
    expect([...mode.options].map((o) => o.textContent)).toEqual(["Default (Auto)", "Read Only", "Auto"]);
    choose(mode, "read-only");
    toggle($("#watch-pr-start-now", form) as HTMLInputElement);
    toggle($("#watch-pr-include-existing", form) as HTMLInputElement);
    tap(button("Watch", $(wide() ? '[data-overlay="dialog"]' : '[data-overlay="sheet"]')!));

    await vi.waitFor(() => expect(h.sent("POST", "/api/prs/watch")).toHaveLength(1));
    expect(h.sent("POST", "/api/prs/watch")[0]!.body).toEqual({
      prs: ["https://github.com/acme/api/pull/40", "acme/web#5"],
      agent: "codex",
      cwd: "/work/api",
      session_id: null,
      model: "gpt-5",
      effort: "high",
      mode: "read-only",
      include_existing: false,
      start_now: false,
    });
    await detailFor(newId);
    expect(location.hash).toBe(prHash(newId));
    await vi.waitFor(() => expect($("[data-watch-pr]")).toBeNull());
  });

  test("resuming an existing session sends it with its agent and folder", async () => {
    h.mount(
      {
        sessions: SESSIONS,
        prs: PRS,
        handle: (req) => (req.path === "/api/prs/watch" ? [{ input: "acme/web#5", ok: false, error: "not found" }] : undefined),
      },
      { hash: "#/prs" },
    );
    await vi.waitFor(() => expect(rowFor(API_12)).not.toBeNull());
    tap(button("Watch", $("[data-pr-list]")!));
    const form = await find("[data-watch-pr]");
    await vi.waitFor(() => expect($('#watch-pr-session option[value="s2"]', form)).not.toBeNull());

    choose($("#watch-pr-session", form) as HTMLSelectElement, "s2");
    // The agent follows the session and can't be changed.
    expect($('[data-watch-agent][aria-pressed="true"]', form)?.dataset.watchAgent).toBe("codex");
    expect(($('[data-watch-agent="claude"]', form) as HTMLButtonElement).disabled).toBe(true);
    typeInto($("#watch-pr-refs", form) as HTMLInputElement, "acme/web#5");
    tap(button("Watch", $(wide() ? '[data-overlay="dialog"]' : '[data-overlay="sheet"]')!));
    await vi.waitFor(() => expect(h.sent("POST", "/api/prs/watch")).toHaveLength(1));
    expect(h.sent("POST", "/api/prs/watch")[0]!.body).toMatchObject({
      prs: ["acme/web#5"],
      session_id: "s2",
      agent: "codex",
      cwd: "/work/api",
      include_existing: true,
      start_now: true,
    });
    // A failed ref keeps the overlay open with the error.
    await vi.waitFor(() => expect($("[data-watch-results]")?.textContent).toContain("not found"));
    expect($("[data-watch-pr]")).not.toBeNull();
  });

  test("defaults come from the newWatch config", async () => {
    h.mount(
      {
        sessions: SESSIONS,
        prs: PRS,
        config: { newWatch: { model: "opus", effort: "max", startNow: false, includeExisting: false, onlyMine: true, repoRoots: [] } },
        catalogs: [agentCatalog("claude", { sonnet: ["low"], opus: ["low", "max"] })],
      },
      { hash: "#/prs" },
    );
    await vi.waitFor(() => expect(rowFor(API_12)).not.toBeNull());
    tap(button("Watch", $("[data-pr-list]")!));
    const form = await find("[data-watch-pr]");
    await vi.waitFor(() => expect(($("#watch-pr-model", form) as HTMLSelectElement).value).toBe("opus"));
    expect(($("#watch-pr-effort", form) as HTMLSelectElement).value).toBe("max");
    expect(($("#watch-pr-start-now", form) as HTMLInputElement).checked).toBe(false);
    expect(($("#watch-pr-include-existing", form) as HTMLInputElement).checked).toBe(false);
  });
});
