import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { flush } from "solid-js";
import "../../../apps/desktop-ui/src/index.css";
import type { ProjectDetail } from "../src/daemon/generated/protocol";
import { prHash } from "../src/app/route-selection";
import {
  attentionItem,
  projectDetail,
  projectPrNode,
  projectRepo,
  projectRoomNode,
  projectSessionNode,
  projectSummary,
  room,
  session,
} from "./fixtures";
import {
  $,
  $$,
  button,
  buttons,
  find,
  prEntry,
  tap,
  typeInto,
  useWorkHarness,
  wide,
} from "./helpers-work";

const h = useWorkHarness();
const PANEL_WIDTH_KEY = "leash_project_node_panel_width";

beforeEach(() => {
  localStorage.removeItem(PANEL_WIDTH_KEY);
});

afterEach(() => {
  localStorage.removeItem(PANEL_WIDTH_KEY);
});

const REPO = "github.com/acme/api";
const REPO_LABEL = "acme/api";
const PR_OPEN = `${REPO}#12`;
const PR_MERGED = `${REPO}#9`;

const openPr = prEntry(PR_OPEN, {
  title: "Graph work",
  pr_lifecycle: "open",
  watch_paused: false,
  human_open: 1,
});

const mergedPr = prEntry(PR_MERGED, {
  title: "Shipped feature",
  pr_lifecycle: "merged",
  watch_paused: true,
  closed_at: 123,
});

function makeDetail(overrides: Partial<ProjectDetail> = {}): ProjectDetail {
  const project = projectSummary("p1", {
    title: "Atlas",
    description: "Project graph work",
    session_count: 3,
    active_session_count: 2,
    pr_open_count: 1,
    pr_merged_count: 1,
    repo_count: 1,
    attention_count: 3,
  });
  return projectDetail(project, {
    sessions: [
      projectSessionNode("s1", {
        title: "Active API session",
        cwd: "/work/api",
        worktree_path: "/work/api-wt",
        worktree_branch: "feat/graph",
        status: "running",
        project_origin: "attached",
        repo_keys: [REPO],
      }),
      projectSessionNode("s2", {
        title: "Archived API session",
        cwd: "/work/api",
        status: "exited",
        project_origin: "created",
        archived_at: 5000,
        repo_keys: [REPO],
      }),
    ],
    rooms: [
      projectRoomNode("r1", {
        name: "Review room",
        cwd: "/work/api",
        member_count: 2,
        project_origin: "attached",
        repo_keys: [REPO],
      }),
    ],
    prs: [
      projectPrNode(openPr, { session_ids: ["s1"], repo_key: REPO }),
      projectPrNode(mergedPr, { session_ids: ["s1"], repo_key: REPO }),
    ],
    repos: [
      projectRepo(REPO, {
        label: REPO_LABEL,
        local_paths: ["/work/api"],
        session_ids: ["s1"],
        room_ids: ["r1"],
        pr_ids: [PR_OPEN, PR_MERGED],
      }),
    ],
    attention: [
      attentionItem("approval", "appr-1", {
        title: "Run command?",
        detail: "Active API session",
        session_id: "s1",
        created_at: Date.now() - 10_000,
      }),
      attentionItem("elicitation", "q-1", {
        title: "Which branch?",
        detail: "Active API session",
        session_id: "s1",
        created_at: Date.now() - 20_000,
      }),
      attentionItem("human_comment", "c-1", {
        title: "Please add tests",
        detail: "@alice on Graph work",
        pr_id: PR_OPEN,
        created_at: Date.now() - 30_000,
      }),
    ],
    ...overrides,
  });
}

function closeTopPanel() {
  const close =
    $('[data-project-node-panel] button[aria-label="Close"]') ??
    $('[role="dialog"] button[aria-label="Close"]') ??
    $$('button[aria-label="Close"]').at(-1);
  tap(close!);
}

function dragHandle(handle: HTMLElement, dx: number, startX = 500) {
  handle.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: startX, pointerId: 1, bubbles: true }));
  flush();
  window.dispatchEvent(new PointerEvent("pointermove", { button: 0, clientX: startX + dx, pointerId: 1, bubbles: true }));
  flush();
  window.dispatchEvent(new PointerEvent("pointerup", { button: 0, clientX: startX + dx, pointerId: 1, bubbles: true }));
  flush();
}

describe("projects", () => {
  test("lists projects, filters by status and creates a project", async () => {
    const data: {
      projects: ReturnType<typeof projectSummary>[];
      projectDetails: Record<string, ProjectDetail>;
      handle: (req: { method: string; path: string; body: unknown }) => unknown;
    } = {
      projects: [
        projectSummary("p1", { title: "Atlas", status: "open", attention_count: 2, session_count: 2, pr_open_count: 1, repo_count: 1 }),
        projectSummary("p2", { title: "Beta", status: "completed" }),
        projectSummary("p3", { title: "Gamma", status: "canceled" }),
      ],
      projectDetails: { p1: makeDetail() },
      handle: (req: { method: string; path: string; body: unknown }) => {
        if (req.method === "POST" && req.path === "/api/projects") {
          const body = req.body as { title: string; description?: string };
          const summary = projectSummary("p-new", {
            title: body.title,
            description: body.description ?? "",
            status: "open",
          });
          const detail = projectDetail(summary);
          data.projects.push(summary);
          data.projectDetails = { ...data.projectDetails, "p-new": detail };
          return detail;
        }
        return undefined;
      },
    };
    h.mount(data, { hash: "#/projects" });
    await vi.waitFor(() => expect($$("[data-project-list] [data-project-id]")).toHaveLength(1));
    expect($('[data-project-list] [data-project-id="p1"]')!.textContent).toContain("Atlas");
    expect($('[data-project-list] [data-project-id="p1"]')!.textContent).toContain("2");
    // Nav badge sums attention across open projects.
    expect($('[data-view="projects"]')!.textContent).toContain("2");

    tap($('[data-project-filter="completed"]')!);
    await vi.waitFor(() => expect($$("[data-project-list] [data-project-id]").map((r) => r.dataset.projectId)).toEqual(["p2"]));

    tap($('[data-project-filter="canceled"]')!);
    await vi.waitFor(() => expect($$("[data-project-list] [data-project-id]").map((r) => r.dataset.projectId)).toEqual(["p3"]));

    tap($('[data-project-filter="open"]')!);
    await vi.waitFor(() => expect($$("[data-project-list] [data-project-id]")).toHaveLength(1));

    tap(button("New Project"));
    const form = await find("[data-create-project]");
    typeInto($('input[aria-label="Project title"]', form) as HTMLInputElement, "Fresh project");
    typeInto($('textarea[aria-label="Project description"]', form) as HTMLTextAreaElement, "A fresh description");
    tap(button("Create project"));
    await vi.waitFor(() => expect(h.sent("POST", "/api/projects")).toHaveLength(1));
    expect(h.sent("POST", "/api/projects")[0]!.body).toEqual({ title: "Fresh project", description: "A fresh description" });
    await find('[data-project-detail="p-new"]');
    expect(location.hash).toBe("#/projects/p-new");
    expect($('[data-project-detail="p-new"]')!.textContent).toContain("Fresh project");
  });

  test("project detail shows stats, attention items and the interactive graph with node panels", async () => {
    const detail = makeDetail();
    const data = {
      sessions: [session("s1", { title: "Active API session", cwd: "/work/api" })],
      prs: [openPr],
      projects: [detail.project],
      projectDetails: { p1: detail },
    };
    h.mount(data, { hash: "#/projects/p1" });
    const pane = await find('[data-project-detail="p1"]');
    await find('[data-project-graph]', pane);

    expect($('[data-project-stat="sessions"]', pane)!.textContent).toContain("3");
    expect($('[data-project-stat="prs"]', pane)!.textContent).toContain("1 open");
    expect($('[data-project-stat="prs"]', pane)!.textContent).toContain("1 merged");
    expect($('[data-project-stat="repos"]', pane)!.textContent).toContain("1");
    expect($$("[data-project-attention-item]", pane)).toHaveLength(3);

    expect($('[data-project-node="project:p1"]', pane)).not.toBeNull();
    expect($('[data-project-node="session:s1"]', pane)).not.toBeNull();
    expect($('[data-project-node="room:r1"]', pane)).not.toBeNull();
    expect($(`[data-project-node="pr:${CSS.escape(PR_OPEN)}"]`, pane)).not.toBeNull();
    expect($(`[data-project-node="repo:${CSS.escape(REPO)}"]`, pane)).not.toBeNull();
    expect($('[data-project-node="session:s2"]', pane)!.dataset.archived).toBe("true");
    expect($(`[data-project-edge="project:p1->session:s1"]`, pane)).not.toBeNull();
    expect($$("[data-project-graph] svg text", pane).map((el) => el.textContent?.trim())).toEqual([
      "Project",
      "Sessions & Rooms",
      "Repos",
      "PRs",
    ]);
    const repoLeft = parseFloat($(`[data-project-node="repo:${CSS.escape(REPO)}"]`, pane)!.style.left);
    const prLeft = parseFloat($(`[data-project-node="pr:${CSS.escape(PR_OPEN)}"]`, pane)!.style.left);
    expect(repoLeft).toBeLessThan(prLeft);
    expect($(`[data-project-edge="pr:${CSS.escape(PR_OPEN)}->repo:${CSS.escape(REPO)}"]`, pane)).not.toBeNull();

    // Clicking a session node opens the contextual details panel with worktree info.
    tap($('[data-project-node="session:s1"]', pane)!);
    const sessionPanel = await find('[data-project-node-detail="session:s1"]');
    expect(sessionPanel.textContent).toContain("attached");
    expect(sessionPanel.textContent).toContain("feat/graph");
    expect(sessionPanel.textContent).toContain("/work/api-wt");
    expect(button("Open chat", sessionPanel)).not.toBeNull();
    expect(button("Detach from project", sessionPanel)).not.toBeNull();
    closeTopPanel();

    // Archived sessions are read-only in the panel.
    tap($('[data-project-node="session:s2"]', pane)!);
    const archivedPanel = await find('[data-project-node-detail="session:s2"]');
    expect(archivedPanel.textContent).toContain("archived");
    expect(archivedPanel.textContent).toContain("cannot be detached");
    expect(buttons("Open chat", archivedPanel)).toHaveLength(0);
    closeTopPanel();

    // Keyboard activation (Enter/Space) works on graph nodes too.
    const roomNode = $('[data-project-node="room:r1"]', pane)!;
    roomNode.focus();
    roomNode.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const roomPanel = await find('[data-project-node-detail="room:r1"]');
    expect(roomPanel.textContent).toContain("Review room");
    expect(roomPanel.textContent).toContain("2 bots");
    expect(button("Open room", roomPanel)).not.toBeNull();
    closeTopPanel();

    // PR node shows lifecycle/paused state and actions.
    tap($(`[data-project-node="pr:${CSS.escape(PR_OPEN)}"]`, pane)!);
    const prPanel = await find(`[data-project-node-detail="pr:${CSS.escape(PR_OPEN)}"]`);
    expect(prPanel.textContent).toContain("Graph work");
    expect(button("Pause watching", prPanel)).not.toBeNull();
    expect(button("Check now", prPanel)).not.toBeNull();
    closeTopPanel();

    // Repo node details list local paths and linked items.
    tap($(`[data-project-node="repo:${CSS.escape(REPO)}"]`, pane)!);
    const repoPanel = await find(`[data-project-node-detail="repo:${CSS.escape(REPO)}"]`);
    expect(repoPanel.textContent).toContain(REPO);
    expect(repoPanel.textContent).toContain("/work/api");
    closeTopPanel();

    // Toggle to the grouped list view (accessible/phone fallback).
    tap($('[data-project-view-mode="list"]', pane)!);
    await find("[data-project-grouped-list]", pane);
    expect($("[data-project-graph]", pane)).toBeNull();
    expect($("[data-project-grouped-list]", pane)!.textContent).toContain("Archived API session");
    tap($('[data-project-list-node="session:s1"]', pane)!);
    await find('[data-project-node-detail="session:s1"]');
    closeTopPanel();

    // Attention items navigate to the session or PR.
    tap($('[data-project-attention-item="human_comment:c-1"]', pane)!);
    await vi.waitFor(() => expect(location.hash).toBe(prHash(PR_OPEN)));
  });

  test("detach confirmation lists affected PRs and created sessions cannot detach", async () => {
    const attachedPr = prEntry(PR_OPEN, { title: "Linked PR", pr_lifecycle: "open" });
    const detail = makeDetail({
      sessions: [
        projectSessionNode("s-att", {
          title: "Attached session",
          project_origin: "attached",
          repo_keys: [REPO],
        }),
        projectSessionNode("s-created", {
          title: "Created session",
          project_origin: "created",
          repo_keys: [REPO],
        }),
      ],
      rooms: [],
      prs: [projectPrNode(attachedPr, { session_ids: ["s-att"], repo_key: REPO })],
      repos: [projectRepo(REPO, { label: REPO_LABEL, local_paths: ["/work/api"], session_ids: ["s-att"], pr_ids: [PR_OPEN] })],
      attention: [],
    });
    const updated = makeDetail({
      sessions: [
        projectSessionNode("s-created", {
          title: "Created session",
          project_origin: "created",
          repo_keys: [REPO],
        }),
      ],
      rooms: [],
      prs: [],
      repos: [projectRepo(REPO, { label: REPO_LABEL, local_paths: ["/work/api"], session_ids: [] })],
      attention: [],
    });
    const data: {
      sessions: ReturnType<typeof session>[];
      projects: ReturnType<typeof projectSummary>[];
      projectDetails: Record<string, ProjectDetail>;
      handle: (req: { method: string; path: string; query: Record<string, string>; body: unknown }) => unknown;
    } = {
      sessions: [session("s-att"), session("s-created")],
      projects: [detail.project],
      projectDetails: { p1: detail },
      handle: (req) => {
        if (req.method === "GET" && req.path === "/api/projects/p1/detach-preview") {
          expect(req.query).toEqual({ session_id: "s-att" });
          return { can_detach: true, reason: null, affected_prs: [attachedPr] };
        }
        if (req.method === "POST" && req.path === "/api/projects/p1/detach") {
          data.projectDetails = { p1: updated };
          return updated;
        }
        return undefined;
      },
    };
    h.mount(data, { hash: "#/projects/p1" });
    const pane = await find('[data-project-detail="p1"]');
    await find('[data-project-graph]', pane);

    // Created sessions show no detach action.
    tap($('[data-project-node="session:s-created"]', pane)!);
    const createdPanel = await find('[data-project-node-detail="session:s-created"]');
    expect(createdPanel.textContent).toContain("cannot be detached");
    expect(buttons("Detach from project", createdPanel)).toHaveLength(0);
    closeTopPanel();

    // Attached sessions open the preview dialog listing affected PRs.
    tap($('[data-project-node="session:s-att"]', pane)!);
    const attachedPanel = await find('[data-project-node-detail="session:s-att"]');
    tap(button("Detach from project", attachedPanel));
    const dialog = await find("[data-detach-dialog]");
    await vi.waitFor(() => expect(h.sent("GET", "/api/projects/p1/detach-preview")).toHaveLength(1));
    const affected = await find(`[data-detach-affected-pr="${CSS.escape(PR_OPEN)}"]`, dialog);
    expect(affected.textContent).toContain("Linked PR");
    expect(dialog.textContent).toContain("1 PR will lose its link");

    tap($("[data-detach-confirm]")!);
    await vi.waitFor(() => expect(h.sent("POST", "/api/projects/p1/detach")).toHaveLength(1));
    expect(h.sent("POST", "/api/projects/p1/detach")[0]!.body).toEqual({ session_id: "s-att" });
    await vi.waitFor(() => expect($("[data-detach-dialog]")).toBeNull());
    await vi.waitFor(() => expect($('[data-project-node="session:s-att"]', pane)).toBeNull());
  });

  test("creating a session in a completed project asks to reopen first", async () => {
    const detail = makeDetail({
      project: projectSummary("p1", {
        title: "Atlas",
        status: "completed",
        repo_count: 1,
        attention_count: 0,
      }),
      attention: [],
    });
    detail.project = { ...detail.project, status: "completed" };
    const created = session("s-new", { title: "New session", cwd: "/work/api", project_id: "p1", project_origin: "created" });
    const data = {
      sessions: [session("s1", { cwd: "/work/api" })],
      projects: [detail.project],
      projectDetails: { p1: detail },
      handle: (req: { method: string; path: string }) => {
        if (req.method === "POST" && req.path === "/api/sessions") return created;
        return undefined;
      },
    };
    h.mount(data, { hash: "#/projects/p1" });
    const pane = await find('[data-project-detail="p1"]');
    await find('[data-project-graph]', pane);

    tap(button("New Session", pane));
    const reopen = await find("[data-reopen-confirm]");
    expect(reopen.textContent).toContain("Atlas");
    expect(reopen.textContent).toContain("completed");
    tap(button("Reopen project"));

    const form = await find("[data-new-session]");
    tap(button("Start ACP session"));
    await vi.waitFor(() => expect(h.sent("POST", "/api/sessions")).toHaveLength(1));
    expect(h.sent("POST", "/api/sessions")[0]!.body).toMatchObject({
      project_id: "p1",
      reopen_project: true,
      cwd: "/work/api",
    });
    expect(form).not.toBeNull();
  });

  test("project detail edits title, description and status", async () => {
    const detail = makeDetail({ attention: [] });
    const data = {
      projects: [detail.project],
      projectDetails: { p1: detail },
    };
    h.mount(data, { hash: "#/projects/p1" });
    const pane = await find('[data-project-detail="p1"]');
    await find('[data-project-graph]', pane);

    const title = $('input[aria-label="Project title"]', pane) as HTMLInputElement;
    typeInto(title, "Atlas v2");
    tap($("[data-project-save]")!);
    await vi.waitFor(() => expect(h.sent("PATCH", "/api/projects/p1")).toHaveLength(1));
    expect(h.sent("PATCH", "/api/projects/p1")[0]!.body).toMatchObject({ title: "Atlas v2" });
    await vi.waitFor(() => expect(($('input[aria-label="Project title"]', pane) as HTMLInputElement).value).toBe("Atlas v2"));

    const status = $('select[aria-label="Project status"]', pane) as HTMLSelectElement;
    status.value = "completed";
    status.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(h.sent("PATCH", "/api/projects/p1")).toHaveLength(2));
    expect(h.sent("PATCH", "/api/projects/p1")[1]!.body).toEqual({ status: "completed" });
  });

  test("attaching an existing session to a completed project asks to reopen it", async () => {
    const detail = makeDetail({
      project: projectSummary("p1", { title: "Atlas", status: "completed", attention_count: 0 }),
      attention: [],
    });
    const data = {
      sessions: [session("s-free", { title: "Free session", cwd: "/work/api", status: "idle" })],
      projects: [detail.project],
      projectDetails: { p1: detail },
    };
    h.mount(data, { hash: "#/projects/p1" });
    const pane = await find('[data-project-detail="p1"]');
    tap(button("Attach existing", pane));
    const dialog = await find("[data-attach-existing]");
    const option = await find('[data-attach-candidate="session:s-free"]', dialog);
    expect(option.textContent).toContain("Free session");
    tap(option);
    tap(button("Attach"));
    const reopen = await find("[data-reopen-confirm]");
    expect(reopen.textContent).toContain("attach this session");
    tap(button("Reopen project"));
    await vi.waitFor(() => expect(h.sent("POST", "/api/projects/p1/attach")).toHaveLength(1));
    expect(h.sent("POST", "/api/projects/p1/attach")[0]!.body).toEqual({
      session_id: "s-free",
      reopen_project: true,
    });
  });

  test("node details open inline in a resizable column on wide screens", async () => {
    if (!wide()) return;
    const detail = makeDetail();
    const data = {
      sessions: [session("s1", { title: "Active API session", cwd: "/work/api" })],
      prs: [openPr],
      projects: [detail.project],
      projectDetails: { p1: detail },
    };
    h.mount(data, { hash: "#/projects/p1" });
    const pane = await find('[data-project-detail="p1"]');
    await find("[data-project-graph]", pane);

    tap($('[data-project-node="session:s1"]', pane)!);
    const aside = await find("[data-project-node-panel]", pane);
    expect(aside.closest("[data-project-detail]")).toBe(pane);
    expect($('[role="dialog"]')).toBeNull();
    expect(aside.getAttribute("aria-modal")).toBeNull();
    expect(aside.textContent).toContain("Session node");
    const sessionDetail = await find('[data-project-node-detail="session:s1"]', aside);
    expect(sessionDetail.textContent).toContain("feat/graph");

    // Left project pane and right node panel sit side by side without overlapping.
    const main = $("[data-project-main]", pane)!;
    const mainRect = main.getBoundingClientRect();
    const asideRect = aside.getBoundingClientRect();
    expect(mainRect.width).toBeGreaterThan(0);
    expect(asideRect.width).toBeGreaterThan(0);
    expect(asideRect.left).toBeGreaterThanOrEqual(mainRect.right - 2);

    // Selecting another node swaps the panel content in place and resets its scroll.
    const scroll = $("[data-project-node-scroll]", aside)!;
    scroll.scrollTop = 120;
    flush();
    const beforeSwitch = $(`[data-project-node="room:r1"]`, pane)!;
    tap(beforeSwitch);
    await find('[data-project-node-detail="room:r1"]', aside);
    expect($$("[data-project-node-panel]")).toHaveLength(1);
    expect(pane.querySelector("[data-project-node-panel]")).toBe(aside);
    expect($('[data-project-node-detail="session:s1"]', aside)).toBeNull();
    expect(scroll.scrollTop).toBe(0);

    // Drag resizing: dragging the left edge left widens it, right narrows it.
    const handle = await find("[data-project-node-resize]", aside);
    const hostW = pane.getBoundingClientRect().width;
    const upper = Math.max(280, Math.min(640, hostW - 320, Math.floor(hostW * 0.55)));
    const clampPanel = (w: number) => Math.round(Math.max(280, Math.min(w, upper)));
    const defaultWidth = clampPanel(Math.round(Math.max(300, Math.min(420, hostW * 0.38))));
    expect(aside.style.width).toBe(`${defaultWidth}px`);

    dragHandle(handle, -80);
    const widened = clampPanel(defaultWidth + 80);
    expect(widened).toBeGreaterThan(defaultWidth);
    expect(aside.style.width).toBe(`${widened}px`);
    expect(Number(localStorage.getItem(PANEL_WIDTH_KEY))).toBe(widened);
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");

    dragHandle(handle, 900);
    expect(aside.style.width).toBe("280px");
    expect(localStorage.getItem(PANEL_WIDTH_KEY)).toBe("280");

    dragHandle(handle, -900);
    expect(aside.style.width).toBe(`${clampPanel(upper)}px`);
    expect(Number(localStorage.getItem(PANEL_WIDTH_KEY))).toBe(clampPanel(upper));

    // Double-click resets to the default width and clears storage.
    handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    flush();
    expect(localStorage.getItem(PANEL_WIDTH_KEY)).toBeNull();
    expect(aside.style.width).toBe(`${defaultWidth}px`);

    // Keyboard resizing on the separator.
    handle.focus();
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    flush();
    const afterLeft = clampPanel(defaultWidth + 16);
    expect(aside.style.width).toBe(`${afterLeft}px`);
    expect(Number(localStorage.getItem(PANEL_WIDTH_KEY))).toBe(afterLeft);

    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    flush();
    expect(aside.style.width).toBe(`${clampPanel(afterLeft - 16)}px`);

    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", shiftKey: true, bubbles: true }));
    flush();
    expect(parseFloat(aside.style.width)).toBe(clampPanel(defaultWidth + 32));

    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    flush();
    expect(aside.style.width).toBe("280px");
    expect(localStorage.getItem(PANEL_WIDTH_KEY)).toBe("280");

    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    flush();
    expect(parseFloat(aside.style.width)).toBe(clampPanel(upper));

    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "0", bubbles: true }));
    flush();
    expect(aside.style.width).toBe(`${defaultWidth}px`);
    expect(localStorage.getItem(PANEL_WIDTH_KEY)).toBeNull();

    // Escape closes the inline panel when focus is inside the panel.
    handle.focus();
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    await vi.waitFor(() => expect($("[data-project-node-panel]")).toBeNull());

    // Escape also closes it when focus is inside the graph.
    tap($('[data-project-node="session:s1"]', pane)!);
    await find("[data-project-node-panel]", pane);
    const roomNode = $('[data-project-node="room:r1"]', pane)!;
    roomNode.focus();
    roomNode.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    await vi.waitFor(() => expect($("[data-project-node-panel]")).toBeNull());
  });

  test("restores and clamps the persisted inline panel width on mount", async () => {
    if (!wide()) return;
    localStorage.setItem(PANEL_WIDTH_KEY, "9999");
    const detail = makeDetail();
    const data = {
      sessions: [session("s1", { title: "Active API session", cwd: "/work/api" })],
      prs: [openPr],
      projects: [detail.project],
      projectDetails: { p1: detail },
    };
    h.mount(data, { hash: "#/projects/p1" });
    const pane = await find('[data-project-detail="p1"]');
    await find("[data-project-graph]", pane);
    tap($('[data-project-node="session:s1"]', pane)!);
    const aside = await find("[data-project-node-panel]", pane);
    const hostW = pane.getBoundingClientRect().width;
    const upper = Math.max(280, Math.min(640, hostW - 320, Math.floor(hostW * 0.55)));
    expect(parseFloat(aside.style.width)).toBe(Math.round(upper));
  });

  test("phone node details still open in a bottom sheet", async () => {
    if (wide()) return;
    const detail = makeDetail();
    const data = {
      sessions: [session("s1", { title: "Active API session", cwd: "/work/api" })],
      prs: [openPr],
      projects: [detail.project],
      projectDetails: { p1: detail },
    };
    h.mount(data, { hash: "#/projects/p1" });
    const pane = await find('[data-project-detail="p1"]');
    await find("[data-project-graph]", pane);
    tap($('[data-project-node="session:s1"]', pane)!);
    const panel = await find('[data-project-node-detail="session:s1"]');
    expect($('[role="dialog"]')).not.toBeNull();
    expect(panel.closest('[role="dialog"]')).not.toBeNull();
    expect($("[data-project-node-panel]")).toBeNull();
    closeTopPanel();
    await vi.waitFor(() => expect($('[data-project-node-detail="session:s1"]')).toBeNull());
  });

  test("creating a room in a completed project also asks to reopen first", async () => {
    const detail = makeDetail({
      project: projectSummary("p1", { title: "Atlas", status: "completed", attention_count: 0 }),
      attention: [],
    });
    const createdRoom = room("r-new", { title: "Fresh room", cwd: "/work/api" });
    const data = {
      sessions: [session("s1", { cwd: "/work/api" })],
      projects: [detail.project],
      projectDetails: { p1: detail },
      handle: (req: { method: string; path: string }) => {
        if (req.method === "POST" && req.path === "/api/rooms") return createdRoom;
        return undefined;
      },
    };
    h.mount(data, { hash: "#/projects/p1" });
    const pane = await find('[data-project-detail="p1"]');
    await find('[data-project-graph]', pane);
    tap(button("New Room", pane));
    const reopen = await find("[data-reopen-confirm]");
    expect(reopen.textContent).toContain("create a new room");
    tap(button("Reopen project"));
    await find("[data-new-session]");
    tap(button("Create bot room"));
    await vi.waitFor(() => expect(h.sent("POST", "/api/rooms")).toHaveLength(1));
    expect(h.sent("POST", "/api/rooms")[0]!.body).toMatchObject({
      project_id: "p1",
      reopen_project: true,
      cwd: "/work/api",
    });
  });
});
