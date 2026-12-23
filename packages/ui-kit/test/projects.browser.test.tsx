import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { flush } from "solid-js";
import "../../../apps/desktop-ui/src/index.css";
import type { ProjectDetail } from "../src/daemon/generated/protocol";
import { prHash } from "../src/app/route-selection";
import { roomsSlot } from "../src/features/rooms/RoomDetailPane";
import { FakeWebSocket } from "./fake-daemon";
import {
  attentionItem,
  projectDetail,
  projectPrNode,
  projectRepo,
  projectRoomNode,
  projectSessionNode,
  projectSummary,
  room,
  roomMessage,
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
const NODE_PANEL_WIDTH_KEY = "leash_project_node_panel_width";
const CHAT_PANEL_WIDTH_KEY = "leash_project_chat_panel_width";
const withRooms = { rooms: roomsSlot({ openBotsManager: () => {} }) };

// Preload the lazy ProjectsView chunk so the first test doesn't race the 1s waitFor under full-suite load.
beforeAll(async () => {
  await import("../src/features/projects/ProjectsView");
});

beforeEach(() => {
  localStorage.removeItem(NODE_PANEL_WIDTH_KEY);
  localStorage.removeItem(CHAT_PANEL_WIDTH_KEY);
});

afterEach(() => {
  localStorage.removeItem(NODE_PANEL_WIDTH_KEY);
  localStorage.removeItem(CHAT_PANEL_WIDTH_KEY);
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
        detail: "Review room",
        room_id: "r1",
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
    $('[data-project-chat-cover] button[aria-label="Back to sessions"]') ??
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
    expect($('[data-project-detail="p-new"]')!.textContent).toContain("A fresh description");
    await vi.waitFor(() => expect($('[data-project-breadcrumb]')?.textContent).toContain("Fresh project"));
  });

  test("project detail opens sessions and rooms in-page while PR and repo nodes open node details", async () => {
    const detail = makeDetail();
    const s1 = session("s1", {
      title: "Active API session",
      cwd: "/work/api",
      worktree_path: "/work/api-wt",
      worktree_branch: "feat/graph",
      status: "idle",
      project_id: "p1",
      project_origin: "attached",
    });
    const s2 = session("s2", {
      title: "Archived API session",
      cwd: "/work/api",
      status: "exited",
      project_id: "p1",
      project_origin: "created",
      archived_at: 5000,
    });
    const r1 = room("r1", {
      title: "Review room",
      cwd: "/work/api",
      project_id: "p1",
      project_origin: "attached",
    });
    const r2 = room("r2", {
      title: "Archived review room",
      cwd: "/work/api",
      project_id: "p1",
      project_origin: "created",
      archived_at: 6000,
    });
    detail.rooms.push(
      projectRoomNode("r2", {
        name: "Archived review room",
        cwd: "/work/api",
        member_count: 1,
        project_origin: "created",
        archived_at: 6000,
        repo_keys: [REPO],
      }),
    );

    const data = {
      sessions: [s1],
      archivedSessions: [s2],
      timelines: {
        s1: [{ type: "user_message" as const, id: "m1", text: "Hello active session", ts_ms: 1 }],
        s2: [{ type: "user_message" as const, id: "m2", text: "Archived timeline message", ts_ms: 1 }],
      },
      rooms: [r1],
      roomDetails: {
        r1: {
          room: r1,
          messages: [roomMessage("r1", "Hello review room", "human")],
          approvals: [],
          elicitations: [],
          artifacts: [],
        },
        r2: {
          room: r2,
          messages: [roomMessage("r2", "Archived room history", "human")],
          approvals: [],
          elicitations: [],
          artifacts: [],
        },
      },
      prs: [openPr],
      projects: [detail.project],
      projectDetails: { p1: detail },
    };
    h.mount(data, { hash: "#/projects/p1", slots: withRooms });
    const pane = await find('[data-project-detail="p1"]');
    await find("[data-project-graph]", pane);

    expect($('[data-project-stat="sessions"]', pane)!.textContent).toContain("3");
    expect($('[data-project-stat="prs"]', pane)!.textContent).toContain("1 open");
    expect($('[data-project-stat="prs"]', pane)!.textContent).toContain("1 merged");
    expect($('[data-project-stat="repos"]', pane)!.textContent).toContain("1");
    expect($$("[data-project-attention-item]", pane)).toHaveLength(3);

    expect($('[data-project-node="project:p1"]', pane)).toBeNull();
    expect($('[data-project-node="session:s1"]', pane)).not.toBeNull();
    expect($('[data-project-node="room:r1"]', pane)).not.toBeNull();
    expect($(`[data-project-node="pr:${CSS.escape(PR_OPEN)}"]`, pane)).not.toBeNull();
    expect($(`[data-project-node="repo:${CSS.escape(REPO)}"]`, pane)).not.toBeNull();
    // Archived sessions and rooms start collapsed into a bottom stack.
    const initialStack = $("[data-project-archived-stack]", pane)!;
    expect(initialStack.dataset.count).toBe("2");
    expect(initialStack.dataset.expanded).toBe("false");
    expect($('[data-project-node="session:s2"]', pane)).toBeNull();
    expect(parseFloat(initialStack.style.top)).toBeGreaterThan(
      parseFloat($('[data-project-node="session:s1"]', pane)!.style.top),
    );
    tap($("[data-project-archived-stack-toggle]", initialStack)!);
    flush();
    expect($("[data-project-archived-stack]", pane)!.dataset.expanded).toBe("true");
    expect($('[data-project-node="session:s2"]', pane)!.dataset.archived).toBe("true");
    expect($(`[data-project-edge="project:p1->session:s1"]`, pane)).toBeNull();
    expect($$("[data-project-graph] svg text", pane).map((el) => el.textContent?.trim())).toEqual([
      "Sessions & Rooms",
      "Repos",
      "PRs",
    ]);
    const repoLeft = parseFloat($(`[data-project-node="repo:${CSS.escape(REPO)}"]`, pane)!.style.left);
    const prLeft = parseFloat($(`[data-project-node="pr:${CSS.escape(PR_OPEN)}"]`, pane)!.style.left);
    expect(repoLeft).toBeLessThan(prLeft);
    expect($(`[data-project-edge="pr:${CSS.escape(PR_OPEN)}->repo:${CSS.escape(REPO)}"]`, pane)).not.toBeNull();

    // Clicking an active session node opens the live SessionChat in-page instead of NodeDetails.
    tap($('[data-project-node="session:s1"]', pane)!);
    const activeChat = await find('[data-session-chat="s1"]');
    expect($('[data-project-node-detail="session:s1"]')).toBeNull();
    expect(location.hash).toBe("#/projects/p1");
    await vi.waitFor(() => expect(activeChat.textContent).toContain("Hello active session"));
    expect($("textarea", activeChat)).not.toBeNull();
    if (wide()) {
      const header = $("[data-project-chat-header]", pane)!;
      expect(header.textContent).toContain("feat/graph");
      const openFull = $("[data-project-panel-open-full]", pane);
      const detach = $("[data-project-panel-detach]", pane);
      const close = $('[data-project-chat-header] button[aria-label="Close"]', pane);
      expect(openFull).not.toBeNull();
      expect(detach).not.toBeNull();
      expect(close).not.toBeNull();
      for (const control of [openFull!, detach!, close!]) {
        expect(control.className).toContain("h-9");
        expect(control.className).toContain("w-9");
        expect(control.className).toContain("bg-transparent");
        expect(control.className).not.toContain("bg-secondary");
        expect(control.className).not.toContain("hover:bg-accent");
        expect(control.className).toContain("hover:text-foreground");
      }
    }
    closeTopPanel();
    await vi.waitFor(() => expect($('[data-session-chat="s1"]')).toBeNull());

    // Clicking an archived session opens it in read-only chat mode with history and no composer.
    tap($('[data-project-node="session:s2"]', pane)!);
    const archivedChat = await find('[data-session-chat="s2"][data-archived="true"]');
    await vi.waitFor(() => expect(archivedChat.textContent).toContain("Archived timeline message"));
    expect($("[data-chat-archived-banner]", archivedChat)).not.toBeNull();
    expect($("textarea", archivedChat)).toBeNull();
    if (wide()) {
      expect($("[data-project-panel-open-full]", pane)).toBeNull();
      expect($("[data-project-panel-detach]", pane)).toBeNull();
    } else {
      tap(await find('[data-session-drawer-trigger="true"]', archivedChat));
      const actions = await find('[data-session-actions-content="true"]');
      expect(actions.querySelectorAll("[data-drawer-action]")).toHaveLength(0);
      expect(buttons("Delete session", actions)).toHaveLength(0);
      expect(buttons("Pause session", actions)).toHaveLength(0);
      tap($('[role="dialog"] button[aria-label="Close"]')!);
    }
    closeTopPanel();
    await vi.waitFor(() => expect($('[data-session-chat="s2"]')).toBeNull());

    // Keyboard activation (Enter) opens an active room in-page in the right rail.
    const roomNode = $('[data-project-node="room:r1"]', pane)!;
    roomNode.focus();
    roomNode.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const activeRoom = await find('[data-room-chat="r1"]');
    expect($('[data-project-node-detail="room:r1"]')).toBeNull();
    await vi.waitFor(() => expect(activeRoom.textContent).toContain("Hello review room"));
    expect($("textarea", activeRoom)).not.toBeNull();
    closeTopPanel();
    await vi.waitFor(() => expect($('[data-room-chat="r1"]')).toBeNull());

    // Archived rooms also open in read-only mode with history and no composer.
    tap($('[data-project-node="room:r2"]', pane)!);
    const archivedRoom = await find('[data-room-chat="r2"][data-archived="true"]');
    await vi.waitFor(() => expect(archivedRoom.textContent).toContain("Archived room history"));
    expect($("[data-room-archived-banner]", archivedRoom)).not.toBeNull();
    expect($("textarea", archivedRoom)).toBeNull();
    if (!wide()) {
      tap($("[data-room-title-trigger]", archivedRoom)!);
      const info = await find('[data-room-info="r2"]');
      expect(info.querySelector("[data-hops]")).toBeNull();
      expect(info.querySelector("#room-title-r2")).toBeNull();
      expect($("[data-room-add-bot]", info)).toBeNull();
      tap($('[role="dialog"] button[aria-label="Close"]')!);
    }
    closeTopPanel();
    await vi.waitFor(() => expect($('[data-room-chat="r2"]')).toBeNull());

    // PR node still opens the contextual NodeDetails panel.
    tap($(`[data-project-node="pr:${CSS.escape(PR_OPEN)}"]`, pane)!);
    const prPanel = await find(`[data-project-node-detail="pr:${CSS.escape(PR_OPEN)}"]`);
    expect(prPanel.textContent).toContain("Graph work");
    expect(button("Pause watching", prPanel)).not.toBeNull();
    expect(button("Check now", prPanel)).not.toBeNull();
    closeTopPanel();

    // Repo node details still list local paths and linked items.
    tap($(`[data-project-node="repo:${CSS.escape(REPO)}"]`, pane)!);
    const repoPanel = await find(`[data-project-node-detail="repo:${CSS.escape(REPO)}"]`);
    expect(repoPanel.textContent).toContain(REPO);
    expect(repoPanel.textContent).toContain("/work/api");
    closeTopPanel();

    // Grouped list view groups archived sessions/rooms at the bottom with the same expandable
    // stack behavior as the graph, while active items stay in their normal sections.
    tap($('[data-project-view-mode="list"]', pane)!);
    const grouped = await find("[data-project-grouped-list]", pane);
    expect($("[data-project-graph]", pane)).toBeNull();
    expect(grouped.textContent).toContain("Active API session");
    expect(grouped.textContent).not.toContain("Archived API session");
    const listStack = $("[data-project-archived-stack]", grouped)!;
    expect(listStack.dataset.count).toBe("2");
    expect(listStack.dataset.expanded).toBe("false");
    expect($('[data-project-list-node="session:s2"]', grouped)).toBeNull();
    expect($('[data-project-list-node="room:r2"]', grouped)).toBeNull();
    tap($("[data-project-archived-stack-toggle]", listStack)!);
    flush();
    expect($("[data-project-archived-stack]", grouped)!.dataset.expanded).toBe("true");
    expect(grouped.textContent).toContain("Archived API session");
    expect($('[data-project-list-node="session:s2"]', grouped)!.dataset.archived).toBe("true");
    expect($('[data-project-list-node="room:r2"]', grouped)!.dataset.archived).toBe("true");
    tap($('[data-project-list-node="session:s2"]', grouped)!);
    const listArchivedChat = await find('[data-session-chat="s2"][data-archived="true"]');
    await vi.waitFor(() => expect(listArchivedChat.textContent).toContain("Archived timeline message"));
    expect($("[data-chat-archived-banner]", listArchivedChat)).not.toBeNull();
    expect($("textarea", listArchivedChat)).toBeNull();
    closeTopPanel();
    await vi.waitFor(() => expect($('[data-session-chat="s2"]')).toBeNull());
    tap($("[data-project-archived-stack-toggle]", grouped)!);
    flush();
    expect($("[data-project-archived-stack]", grouped)!.dataset.expanded).toBe("false");
    expect($('[data-project-list-node="session:s2"]', grouped)).toBeNull();
    expect($('[data-project-list-node="room:r2"]', grouped)).toBeNull();
    tap($('[data-project-list-node="session:s1"]', pane)!);
    await find('[data-session-chat="s1"]');
    closeTopPanel();

    // Session & room attention items open in-page without leaving the project.
    tap($('[data-project-attention-item="approval:appr-1"]', pane)!);
    await find('[data-session-chat="s1"]');
    expect(location.hash).toBe("#/projects/p1");
    closeTopPanel();

    tap($('[data-project-attention-item="elicitation:q-1"]', pane)!);
    await find('[data-room-chat="r1"]');
    expect(location.hash).toBe("#/projects/p1");
    closeTopPanel();

    // PR human comment attention items still navigate to the PR view.
    tap($('[data-project-attention-item="human_comment:c-1"]', pane)!);
    await vi.waitFor(() => expect(location.hash).toBe(prHash(PR_OPEN)));
  });

  test("graph controls are icon-only with tooltips and fullscreen stays inside the project details pane", async () => {
    const detail = makeDetail();
    const s1 = session("s1", {
      title: "Active API session",
      cwd: "/work/api",
      status: "running",
      project_id: "p1",
      project_origin: "attached",
    });
    const data = {
      sessions: [s1],
      timelines: { s1: [{ type: "user_message" as const, id: "m1", text: "Hello fullscreen", ts_ms: 1 }] },
      projects: [detail.project],
      projectDetails: { p1: detail },
    };
    h.mount(data, { hash: "#/projects/p1" });
    const pane = await find('[data-project-detail="p1"]');
    const graph = await find("[data-project-graph]", pane);
    const main = $("[data-project-main]", pane)!;

    const controls = $("[data-graph-control]", pane)!;
    expect($$("button[data-graph-control]", controls).map((b) => b.dataset.graphControl)).toEqual([
      "zoom-in",
      "zoom-out",
      "fit",
      "fullscreen",
    ]);
    for (const control of $$("button[data-graph-control]", controls)) {
      expect(control.textContent?.trim()).toBe("");
      expect(control.getAttribute("title")).toBeTruthy();
      expect(control.getAttribute("aria-label")).toBeTruthy();
    }
    expect($('[data-graph-control="zoom-in"] [data-phosphor-icon="plus"]', controls)).not.toBeNull();
    expect($('[data-graph-control="zoom-out"] [data-phosphor-icon="minus"]', controls)).not.toBeNull();
    expect($('[data-graph-control="fit"] [data-phosphor-icon="frame-corners"]', controls)).not.toBeNull();
    expect($('[data-graph-control="fit"]', controls)!.getAttribute("title")).toBe("Fit to view");
    expect($('[data-graph-control="fullscreen"] [data-phosphor-icon="corners-out"]', controls)).not.toBeNull();
    expect($('[data-graph-control="fullscreen"]', controls)!.getAttribute("title")).toBe("Full screen");

    const viewModes = $$("[data-project-view-mode]", pane);
    expect(viewModes.map((b) => b.dataset.projectViewMode)).toEqual(["graph", "list"]);
    for (const mode of viewModes) {
      expect(mode.textContent?.trim()).toBe("");
      expect(mode.getAttribute("title")).toBeTruthy();
      expect(mode.getAttribute("aria-label")).toBe(mode.getAttribute("title"));
    }
    expect($('[data-project-view-mode="graph"] [data-phosphor-icon="graph"]', pane)).not.toBeNull();
    expect($('[data-project-view-mode="list"] [data-phosphor-icon="list"]', pane)).not.toBeNull();

    const canvas = $("[data-graph-canvas]", graph)!;
    const scaleOf = () => {
      const match = /scale\(([^)]+)\)/.exec(canvas.style.transform);
      expect(match).not.toBeNull();
      return Number(match![1]);
    };
    const initialScale = scaleOf();
    tap($('[data-graph-control="zoom-in"]', controls)!);
    expect(scaleOf()).toBeCloseTo(initialScale * 1.2, 4);
    tap($('[data-graph-control="zoom-out"]', controls)!);
    expect(scaleOf()).toBeCloseTo(initialScale, 4);
    tap($('[data-graph-control="fit"]', controls)!);
    expect(scaleOf()).toBeCloseTo(initialScale, 4);

    if (wide()) {
      tap($('[data-project-node="session:s1"]', pane)!);
      const aside = await find('[data-project-node-panel][data-project-panel-kind="chat"]', pane);
      await find('[data-session-chat="s1"]', aside);
    }

    const beforeHeight = graph.getBoundingClientRect().height;
    tap($('[data-graph-control="fullscreen"]', controls)!);
    await vi.waitFor(() => expect(graph.dataset.fullscreen).toBe("true"));
    expect(graph.closest("[data-project-detail]")).toBe(pane);
    expect(graph.closest("[data-project-main]")).toBe(main);
    expect($("[data-project-stat]", pane)).toBeNull();
    expect($("header", main)!.classList.contains("hidden")).toBe(true);
    expect($('[data-graph-control="fullscreen"]', graph)!.getAttribute("title")).toBe("Exit full screen");
    expect($('[data-graph-control="fullscreen"] [data-phosphor-icon="corners-in"]', graph)).not.toBeNull();

    await vi.waitFor(() => {
      const graphRect = graph.getBoundingClientRect();
      const mainRect = main.getBoundingClientRect();
      expect(graphRect.height).toBeGreaterThan(beforeHeight);
      expect(Math.abs(graphRect.height - mainRect.height)).toBeLessThanOrEqual(2);
    });

    if (wide()) {
      const aside = $('[data-project-node-panel][data-project-panel-kind="chat"]', pane)!;
      expect(aside).not.toBeNull();
      expect($('[data-session-chat="s1"]', aside)).not.toBeNull();
      expect(aside.getBoundingClientRect().left).toBeGreaterThanOrEqual(main.getBoundingClientRect().right - 2);
    }

    // Escape exits fullscreen first and leaves an open session panel visible.
    graph.focus();
    graph.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    await vi.waitFor(() => expect(graph.dataset.fullscreen).toBeUndefined());
    await find('[data-project-stat="sessions"]', pane);
    if (wide()) expect($('[data-session-chat="s1"]', pane)).not.toBeNull();

    // The fullscreen button toggles fullscreen on and off.
    tap($('[data-graph-control="fullscreen"]', controls)!);
    await vi.waitFor(() => expect(graph.dataset.fullscreen).toBe("true"));
    tap($('[data-graph-control="fullscreen"]', controls)!);
    await vi.waitFor(() => expect(graph.dataset.fullscreen).toBeUndefined());
  });

  test("archived session and room nodes are stacked at the bottom and expand on click", async () => {
    const detail = makeDetail({
      sessions: [
        projectSessionNode("s1", { title: "Active session" }),
        projectSessionNode("s2", { title: "Archived one", status: "exited", archived_at: 5000, repo_keys: [REPO] }),
        projectSessionNode("s3", { title: "Archived two", status: "exited", archived_at: 6000, repo_keys: [REPO] }),
      ],
      rooms: [
        projectRoomNode("r1", { name: "Active room", member_count: 2 }),
        projectRoomNode("r2", { name: "Archived room", member_count: 1, archived_at: 7000, repo_keys: [REPO] }),
      ],
      prs: [],
      repos: [projectRepo(REPO, { label: REPO_LABEL, local_paths: ["/work/api"], session_ids: ["s2", "s3"], room_ids: ["r2"] })],
      attention: [],
    });
    const archivedS2 = session("s2", {
      title: "Archived one",
      cwd: "/work/api",
      status: "exited",
      archived_at: 5000,
    });
    const data = {
      sessions: [session("s1", { title: "Active session", cwd: "/work/api" })],
      archivedSessions: [archivedS2],
      timelines: {
        s2: [{ type: "user_message" as const, id: "m2", text: "Archived one history", ts_ms: 1 }],
      },
      projects: [detail.project],
      projectDetails: { p1: detail },
    };
    h.mount(data, { hash: "#/projects/p1", slots: withRooms });
    const pane = await find('[data-project-detail="p1"]');
    await find("[data-project-graph]", pane);

    expect($('[data-project-node="session:s2"]', pane)).toBeNull();
    expect($('[data-project-node="session:s3"]', pane)).toBeNull();
    expect($('[data-project-node="room:r2"]', pane)).toBeNull();
    const stack = await find("[data-project-archived-stack]", pane);
    const toggle = $("[data-project-archived-stack-toggle]", stack)!;
    expect(stack.dataset.count).toBe("3");
    expect(stack.dataset.expanded).toBe("false");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const stackTop = parseFloat(stack.style.top);
    for (const key of ["session:s1", "room:r1"]) {
      expect(parseFloat($(`[data-project-node="${key}"]`, pane)!.style.top)).toBeLessThan(stackTop);
    }

    // Archived edges still show while collapsed, anchored to the stack.
    const archivedEdgeSelectors = [
      `data-project-edge="session:s2->repo:${CSS.escape(REPO)}"`,
      `data-project-edge="session:s3->repo:${CSS.escape(REPO)}"`,
      `data-project-edge="room:r2->repo:${CSS.escape(REPO)}"`,
    ];
    for (const selector of archivedEdgeSelectors) {
      const path = $(`[${selector}]`, pane);
      expect(path, selector).not.toBeNull();
      expect(path!.getAttribute("d")).toBeTruthy();
    }

    // Clicking the stack expands all archived nodes below it, still at the bottom.
    tap(toggle);
    flush();
    expect(stack.dataset.expanded).toBe("true");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const archivedNodes = $$('[data-project-node][data-archived="true"]', pane);
    expect(archivedNodes.map((n) => n.dataset.projectNode).sort()).toEqual([
      "room:r2",
      "session:s2",
      "session:s3",
    ]);
    for (const node of archivedNodes) {
      expect(parseFloat(node.style.top)).toBeGreaterThan(stackTop);
      expect(parseFloat(node.style.left)).toBe(parseFloat(stack.style.left));
    }

    // Clicking an archived session opens its read-only chat.
    tap($('[data-project-node="session:s2"]', pane)!);
    const chat = await find('[data-session-chat="s2"][data-archived="true"]', pane);
    await vi.waitFor(() => expect(chat.textContent).toContain("Archived one history"));
    expect($("[data-chat-archived-banner]", chat)).not.toBeNull();
    expect($("textarea", chat)).toBeNull();
    closeTopPanel();
    await vi.waitFor(() => expect($('[data-session-chat="s2"]')).toBeNull());

    // Clicking the stack header collapses the archived nodes again.
    tap($("[data-project-archived-stack-toggle]", pane)!);
    flush();
    expect($("[data-project-archived-stack]", pane)!.dataset.expanded).toBe("false");
    expect($('[data-project-node="session:s2"]', pane)).toBeNull();
    expect($('[data-project-node="session:s3"]', pane)).toBeNull();
    expect($('[data-project-node="room:r2"]', pane)).toBeNull();
  });

  test("archiving a session opened in the project page immediately shows it archived and hides the composer", async () => {
    const detail = makeDetail();
    const s1 = session("s1", {
      title: "Active API session",
      cwd: "/work/api",
      status: "running",
      project_id: "p1",
      project_origin: "attached",
    });
    let releaseArchive: (() => void) | null = null;
    const data = {
      sessions: [s1],
      timelines: { s1: [{ type: "user_message" as const, id: "m1", text: "Hello archived", ts_ms: 1 }] },
      projects: [detail.project],
      projectDetails: { p1: detail },
      handle: (req: { method: string; path: string }) => {
        if (req.method === "DELETE" && req.path === "/api/sessions/s1") {
          s1.archived_at = 9000;
          const node = detail.sessions.find((s) => s.session_id === "s1");
          if (node) node.archived_at = 9000;
          return new Promise((resolve) => {
            releaseArchive = () => {
              FakeWebSocket.latest()?.emit({ type: "session_removed", session_id: "s1" });
              FakeWebSocket.latest()?.emit({ type: "prs_changed" });
              FakeWebSocket.latest()?.emit({ type: "projects_changed" });
              resolve({ ok: true, removed: false, archived: true });
            };
          });
        }
        return undefined;
      },
    };
    h.mount(data, { hash: "#/projects/p1" });
    const pane = await find('[data-project-detail="p1"]');
    await find("[data-project-graph]", pane);
    tap($('[data-project-node="session:s1"]', pane)!);
    const chat = await find('[data-session-chat="s1"]', pane);
    await find("textarea", chat);
    await vi.waitFor(() => expect(chat.textContent).toContain("Hello archived"));
    expect(chat.dataset.archived).toBeUndefined();

    $('[data-project-node="session:s1"]', pane)!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 140 }),
    );
    flush();
    tap(await find('[data-graph-node-action="archive"]'));
    await vi.waitFor(() => expect(releaseArchive).not.toBeNull());

    // Even while the DELETE request is still pending, the open chat is archived with no composer.
    const archivedChat = $('[data-session-chat="s1"]', pane)!;
    expect(archivedChat.dataset.archived).toBe("true");
    expect($("[data-chat-archived-banner]", archivedChat)).not.toBeNull();
    expect($("textarea", archivedChat)).toBeNull();
    expect(archivedChat.textContent).toContain("Hello archived");

    releaseArchive!();
    await vi.waitFor(() => expect($("[data-project-archived-stack]", pane)?.dataset.count).toBe("2"));
    expect($('[data-project-node="session:s1"]', pane)).toBeNull();
    tap($("[data-project-archived-stack-toggle]", pane)!);
    flush();
    await vi.waitFor(() => expect($('[data-project-node="session:s1"]', pane)?.dataset.archived).toBe("true"));
    const settledChat = $('[data-session-chat="s1"]', pane)!;
    expect(settledChat.dataset.archived).toBe("true");
    expect($("[data-chat-archived-banner]", settledChat)).not.toBeNull();
    expect($("textarea", settledChat)).toBeNull();
  });

  test("right-clicking graph session and room nodes offers edit name and archive actions", async () => {
    const detail = makeDetail();
    const s1 = session("s1", {
      title: "Active API session",
      cwd: "/work/api",
      status: "idle",
      project_id: "p1",
      project_origin: "attached",
    });
    const r1 = room("r1", {
      title: "Review room",
      cwd: "/work/api",
      project_id: "p1",
      project_origin: "attached",
    });
    const data = {
      sessions: [s1],
      rooms: [r1],
      projects: [detail.project],
      projectDetails: { p1: detail },
      handle: (req: { method: string; path: string; body: unknown }) => {
        if (req.method === "PATCH" && req.path === "/api/sessions/s1") {
          const body = req.body as { title: string };
          s1.title = body.title;
          const node = detail.sessions.find((s) => s.session_id === "s1");
          if (node) node.title = body.title;
          return s1;
        }
        if (req.method === "PATCH" && req.path === "/api/rooms/r1") {
          const body = req.body as { title?: string | null };
          const title = body.title ?? "";
          r1.title = title;
          const node = detail.rooms.find((r) => r.room_id === "r1");
          if (node) node.name = title;
          return r1;
        }
        if (req.method === "DELETE" && req.path === "/api/sessions/s1") {
          s1.archived_at = 9000;
          const node = detail.sessions.find((s) => s.session_id === "s1");
          if (node) node.archived_at = 9000;
          FakeWebSocket.latest()?.emit({ type: "session_removed", session_id: "s1" });
          FakeWebSocket.latest()?.emit({ type: "prs_changed" });
          FakeWebSocket.latest()?.emit({ type: "projects_changed" });
          return { ok: true, removed: false, archived: true };
        }
        if (req.method === "DELETE" && req.path === "/api/rooms/r1") {
          r1.archived_at = 9000;
          const node = detail.rooms.find((r) => r.room_id === "r1");
          if (node) node.archived_at = 9000;
          FakeWebSocket.latest()?.emit({ type: "room_removed", room_id: "r1" });
          FakeWebSocket.latest()?.emit({ type: "prs_changed" });
          FakeWebSocket.latest()?.emit({ type: "projects_changed" });
          return { ok: true, deleted: false, archived: true };
        }
        return undefined;
      },
    };
    h.mount(data, { hash: "#/projects/p1", slots: withRooms });
    const pane = await find('[data-project-detail="p1"]');
    await find("[data-project-graph]", pane);

    const openMenu = (selector: string) => {
      $(selector, pane)!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 140 }),
      );
      flush();
    };

    openMenu('[data-project-node="session:s1"]');
    const sessionMenu = await find("[data-graph-node-menu]");
    expect(sessionMenu.getAttribute("role")).toBe("menu");
    expect(sessionMenu.getAttribute("aria-label")).toBe("Session actions");
    expect($('[data-graph-node-action="edit-name"]', sessionMenu)!.textContent).toContain("Edit name");
    expect($('[data-graph-node-action="archive"]', sessionMenu)!.textContent).toContain("Archive");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    expect($("[data-graph-node-menu]")).toBeNull();

    // Edit session name through the dialog; the focus lands in the name input.
    openMenu('[data-project-node="session:s1"]');
    tap(await find('[data-graph-node-action="edit-name"]'));
    const sessionForm = await find("[data-project-node-rename]");
    const sessionInput = $("[data-project-node-rename-input]", sessionForm) as HTMLInputElement;
    expect(sessionInput.value).toBe("Active API session");
    await vi.waitFor(() => expect(document.activeElement).toBe(sessionInput));
    typeInto(sessionInput, "Renamed API session");
    tap(buttons("Save").at(-1)!);
    await vi.waitFor(() => expect(h.sent("PATCH", "/api/sessions/s1")).toHaveLength(1));
    expect(h.sent("PATCH", "/api/sessions/s1")[0]!.body).toEqual({ title: "Renamed API session" });
    await vi.waitFor(() =>
      expect($('[data-project-node="session:s1"]', pane)!.textContent).toContain("Renamed API session"),
    );
    await vi.waitFor(() => expect($("[data-project-node-rename]")).toBeNull());

    // Edit room name.
    openMenu('[data-project-node="room:r1"]');
    expect((await find("[data-graph-node-menu]")).getAttribute("aria-label")).toBe("Room actions");
    tap(await find('[data-graph-node-action="edit-name"]'));
    const roomForm = await find("[data-project-node-rename]");
    const roomInput = $("[data-project-node-rename-input]", roomForm) as HTMLInputElement;
    expect(roomInput.value).toBe("Review room");
    typeInto(roomInput, "Renamed room");
    tap(buttons("Save").at(-1)!);
    await vi.waitFor(() => expect(h.sent("PATCH", "/api/rooms/r1")).toHaveLength(1));
    expect(h.sent("PATCH", "/api/rooms/r1")[0]!.body).toEqual({ title: "Renamed room" });
    await vi.waitFor(() =>
      expect($('[data-project-node="room:r1"]', pane)!.textContent).toContain("Renamed room"),
    );
    await vi.waitFor(() => expect($("[data-project-node-rename]")).toBeNull());

    // Archive the session and the room while fullscreen; both stay in the graph as archived
    // read-only nodes, and the UI remains responsive.
    tap($('[data-graph-control="fullscreen"]', pane)!);
    await vi.waitFor(() => expect($('[data-project-graph]', pane)!.dataset.fullscreen).toBe("true"));
    if (wide()) {
      tap($('[data-project-node="session:s1"]', pane)!);
      await find('[data-project-node-panel][data-project-panel-kind="chat"]', pane);
      await find('[data-session-chat="s1"]', pane);
    }

    openMenu('[data-project-node="session:s1"]');
    tap(await find('[data-graph-node-action="archive"]'));
    await vi.waitFor(() => expect(h.sent("DELETE", "/api/sessions/s1")).toHaveLength(1));
    await vi.waitFor(() => expect($("[data-project-archived-stack]", pane)?.dataset.count).toBe("2"));
    expect($('[data-project-node="session:s1"]', pane)).toBeNull();
    tap($("[data-project-archived-stack-toggle]", pane)!);
    flush();
    expect($('[data-project-node="session:s1"]', pane)!.dataset.archived).toBe("true");
    if (wide()) {
      await find('[data-session-chat="s1"][data-archived="true"]', pane);
      // Opening another chat still works after archiving the first one.
      tap($('[data-project-node="room:r1"]', pane)!);
      await find('[data-room-chat="r1"]', pane);
    }

    openMenu('[data-project-node="room:r1"]');
    tap(await find('[data-graph-node-action="archive"]'));
    await vi.waitFor(() => expect(h.sent("DELETE", "/api/rooms/r1")).toHaveLength(1));
    await vi.waitFor(() => expect($("[data-project-archived-stack]", pane)?.dataset.count).toBe("3"));
    await vi.waitFor(() => expect($('[data-project-node="room:r1"]', pane)!.dataset.archived).toBe("true"));
    if (wide()) await find('[data-room-chat="r1"][data-archived="true"]', pane);

    // Archived nodes no longer offer the actions menu.
    openMenu('[data-project-node="session:s1"]');
    expect($("[data-graph-node-menu]")).toBeNull();

    // Fullscreen still closes and the list rail still toggles after archiving.
    tap($('[data-graph-control="fullscreen"]', pane)!);
    await vi.waitFor(() => expect($('[data-project-graph]', pane)!.dataset.fullscreen).toBeUndefined());
    if (wide()) {
      const toggle = $('[data-list-rail-toggle="projects"]')!;
      tap(toggle);
      await vi.waitFor(() => expect($('[data-split-list]')!.dataset.collapsed).toBe("true"));
      tap($('[data-list-rail-toggle="projects"]')!);
      await vi.waitFor(() => expect($('[data-split-list]')!.dataset.collapsed).toBe("false"));
    }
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
      sessions: [
        session("s-att", { title: "Attached session", project_id: "p1", project_origin: "attached" }),
        session("s-created", { title: "Created session", project_id: "p1", project_origin: "created" }),
      ],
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
    await find("[data-project-graph]", pane);

    // Created sessions show no detach button in the header or actions drawer.
    tap($('[data-project-node="session:s-created"]', pane)!);
    await find('[data-session-chat="s-created"]');
    if (wide()) {
      expect($("[data-project-panel-detach]", pane)).toBeNull();
    } else {
      tap(await find('[data-session-drawer-trigger="true"]'));
      const actions = await find('[data-session-actions-content="true"]');
      expect(buttons("Detach from project", actions)).toHaveLength(0);
      tap($('[role="dialog"] button[aria-label="Close"]')!);
    }
    closeTopPanel();

    // Attached sessions expose Detach (in the rail header on desktop, Actions drawer on phone).
    tap($('[data-project-node="session:s-att"]', pane)!);
    await find('[data-session-chat="s-att"]');
    if (wide()) {
      tap(await find("[data-project-panel-detach]", pane));
    } else {
      tap(await find('[data-session-drawer-trigger="true"]'));
      const actions = await find('[data-session-actions-content="true"]');
      tap(button("Detach from project", actions));
    }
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

  test("room nodes expose Open in Sessions and Detach from project", async () => {
    const rAtt = room("r-att", {
      title: "Attached room",
      cwd: "/work/api",
      project_id: "p1",
      project_origin: "attached",
    });
    const detail = makeDetail({
      sessions: [],
      rooms: [
        projectRoomNode("r-att", {
          name: "Attached room",
          cwd: "/work/api",
          member_count: 1,
          project_origin: "attached",
        }),
      ],
      prs: [],
      repos: [projectRepo(REPO, { label: REPO_LABEL, local_paths: ["/work/api"], room_ids: ["r-att"] })],
      attention: [],
    });
    const updated = makeDetail({ sessions: [], rooms: [], prs: [], repos: [], attention: [] });
    const projectDetails: Record<string, ProjectDetail> = { p1: detail };
    const data = {
      rooms: [rAtt],
      roomDetails: {
        "r-att": {
          room: rAtt,
          messages: [roomMessage("r-att", "Hello attached room", "human")],
          approvals: [],
          elicitations: [],
          artifacts: [],
        },
      },
      projects: [detail.project],
      projectDetails,
      handle: (req: { method: string; path: string; query: Record<string, string>; body: unknown }) => {
        if (req.method === "GET" && req.path === "/api/projects/p1/detach-preview") {
          expect(req.query).toEqual({ room_id: "r-att" });
          return { can_detach: true, reason: null, affected_prs: [] };
        }
        if (req.method === "POST" && req.path === "/api/projects/p1/detach") {
          projectDetails.p1 = updated;
          return updated;
        }
        return undefined;
      },
    };
    h.mount(data, { hash: "#/projects/p1", slots: withRooms });
    const pane = await find('[data-project-detail="p1"]');
    await find("[data-project-graph]", pane);

    tap($('[data-project-node="room:r-att"]', pane)!);
    const roomChat = await find('[data-room-chat="r-att"]');
    await vi.waitFor(() => expect(roomChat.textContent).toContain("Hello attached room"));

    if (wide()) {
      expect($("[data-project-panel-open-full]", pane)).not.toBeNull();
      tap(await find("[data-project-panel-detach]", pane));
    } else {
      tap(await find('[data-session-drawer-trigger="true"]', roomChat));
      const actions = await find("[data-room-actions-content]");
      expect(button("Open in Sessions", actions)).not.toBeNull();
      tap(button("Detach from project", actions));
    }

    const dialog = await find("[data-detach-dialog]");
    await vi.waitFor(() => expect(h.sent("GET", "/api/projects/p1/detach-preview")).toHaveLength(1));
    await vi.waitFor(() => expect(dialog.textContent).toContain("No PRs lose their link to this project."));
    tap($("[data-detach-confirm]")!);
    await vi.waitFor(() => expect(h.sent("POST", "/api/projects/p1/detach")).toHaveLength(1));
    expect(h.sent("POST", "/api/projects/p1/detach")[0]!.body).toEqual({ room_id: "r-att" });
    await vi.waitFor(() => expect($("[data-detach-dialog]")).toBeNull());
    await vi.waitFor(() => expect($('[data-project-node="room:r-att"]', pane)).toBeNull());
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
    const sessions = [session("s1", { cwd: "/work/api" })];
    const projectDetails: Record<string, ProjectDetail> = { p1: detail };
    const data = {
      sessions,
      projects: [detail.project],
      projectDetails,
      handle: (req: { method: string; path: string }) => {
        if (req.method === "POST" && req.path === "/api/sessions") {
          sessions.push(created);
          projectDetails.p1 = {
            ...detail,
            sessions: [
              ...detail.sessions,
              projectSessionNode("s-new", {
                title: "New session",
                cwd: "/work/api",
                status: "idle",
                project_origin: "created",
              }),
            ],
          };
          return created;
        }
        return undefined;
      },
    };
    h.mount(data, { hash: "#/projects/p1" });
    const pane = await find('[data-project-detail="p1"]');
    await find("[data-project-graph]", pane);

    tap(button("New Session", pane));
    const reopen = await find("[data-reopen-confirm]");
    expect(reopen.textContent).toContain("Atlas");
    expect(reopen.textContent).toContain("completed");
    tap(button("Reopen project"));

    await find("[data-new-session]");
    tap(button("Start ACP session"));
    await vi.waitFor(() => expect(h.sent("POST", "/api/sessions")).toHaveLength(1));
    expect(h.sent("POST", "/api/sessions")[0]!.body).toMatchObject({
      project_id: "p1",
      reopen_project: true,
      cwd: "/work/api",
    });
    await vi.waitFor(() => expect($("[data-new-session]")).toBeNull());

    // Stays on the project and opens the created session in the Project right rail.
    expect(location.hash).toBe("#/projects/p1");
    await find('[data-session-chat="s-new"]');
    if (wide()) {
      const aside = await find('[data-project-node-panel][data-project-panel-kind="chat"]');
      await vi.waitFor(() => expect(aside.textContent).toContain("New session"));
    } else {
      const cover = await find('[data-project-chat-cover="session:s-new"]');
      expect(cover.querySelector('[data-session-chat="s-new"]')).not.toBeNull();
    }
  });

  test("project breadcrumb edits the title by double-click and the options menu", async () => {
    const detail = makeDetail({ attention: [] });
    const data = {
      projects: [detail.project],
      projectDetails: { p1: detail },
    };
    h.mount(data, { hash: "#/projects/p1" });
    const pane = await find('[data-project-detail="p1"]');
    await find("[data-project-graph]", pane);

    const breadcrumb = await find("[data-project-breadcrumb]");
    if (wide()) {
      expect(breadcrumb.closest("[data-shell-header]")).not.toBeNull();
      expect($('[data-breadcrumb-root="projects"]', breadcrumb)?.textContent).toBe("Projects");
    } else {
      expect(pane.contains(breadcrumb)).toBe(true);
    }
    const name = await find("[data-breadcrumb-project-name]", breadcrumb);
    expect(name.textContent).toBe("Atlas");
    expect($('select[aria-label="Project status"]', pane)).toBeNull();
    expect($('[data-project-status-select]')).toBeNull();

    // Double-click turns the title into a focused, selected input; Enter saves.
    name.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    flush();
    const input = await vi.waitFor(() => {
      const el = $("[data-project-title-input]") as HTMLInputElement | null;
      expect(el).not.toBeNull();
      expect(document.activeElement).toBe(el);
      expect(el!.selectionStart).toBe(0);
      expect(el!.selectionEnd).toBe("Atlas".length);
      return el!;
    });
    expect(input.getAttribute("aria-label")).toBe("Project title");
    typeInto(input, "Atlas v2");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    flush();
    await vi.waitFor(() => expect(h.sent("PATCH", "/api/projects/p1")).toHaveLength(1));
    expect(h.sent("PATCH", "/api/projects/p1")[0]!.body).toEqual({ title: "Atlas v2" });
    await vi.waitFor(() => expect($("[data-breadcrumb-project-name]")?.textContent).toBe("Atlas v2"));

    // Escape discards an inline title edit without patching.
    $("[data-breadcrumb-project-name]")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    flush();
    const input2 = await vi.waitFor(() => {
      const el = $("[data-project-title-input]") as HTMLInputElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    typeInto(input2, "Discarded title");
    input2.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    flush();
    await vi.waitFor(() => expect($("[data-breadcrumb-project-name]")?.textContent).toBe("Atlas v2"));
    expect(h.sent("PATCH", "/api/projects/p1")).toHaveLength(1);

    // The … options menu offers Edit title, Edit description and status choices.
    $("[data-project-menu-trigger]")!.click();
    flush();
    const editTitle = await find("[data-project-menu-edit-title]");
    expect($("[data-project-menu-edit-description]")).not.toBeNull();
    expect($('[data-project-menu-status="open"]')).not.toBeNull();
    expect($('[data-project-menu-status="completed"]')).not.toBeNull();
    expect($('[data-project-menu-status="canceled"]')).not.toBeNull();
    tap(editTitle);
    const input3 = await vi.waitFor(() => {
      const el = $("[data-project-title-input]") as HTMLInputElement | null;
      expect(el).not.toBeNull();
      expect(document.activeElement).toBe(el);
      return el!;
    });
    typeInto(input3, "Atlas via menu");
    input3.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    flush();
    await vi.waitFor(() => expect(h.sent("PATCH", "/api/projects/p1")).toHaveLength(2));
    expect(h.sent("PATCH", "/api/projects/p1")[1]!.body).toEqual({ title: "Atlas via menu" });
    await vi.waitFor(() => expect($("[data-breadcrumb-project-name]")?.textContent).toBe("Atlas via menu"));
  });

  test("project breadcrumb truncates long titles at 250 characters", async () => {
    const longTitle = "Refactor project breadcrumb header ".repeat(10).trim();
    expect(longTitle.length).toBeGreaterThan(250);
    const detail = makeDetail({
      attention: [],
      project: projectSummary("p1", {
        title: longTitle,
        description: "Project graph work",
        attention_count: 0,
      }),
    });
    const data = {
      projects: [detail.project],
      projectDetails: { p1: detail },
    };
    h.mount(data, { hash: "#/projects/p1" });
    await find('[data-project-detail="p1"]');
    const name = await find("[data-breadcrumb-project-name]");
    expect(name.textContent).toBe(`${longTitle.slice(0, 250)}…`);
    expect(name.getAttribute("title")).toBe(longTitle);
    expect(getComputedStyle(name).textOverflow).toBe("ellipsis");
  });

  test("project reload button sits in the global topbar on wide screens and stays in the detail header on narrow screens", async () => {
    const detail = makeDetail({ attention: [] });
    const data = {
      projects: [detail.project],
      projectDetails: { p1: detail },
    };
    h.mount(data, { hash: "#/projects/p1" });
    const pane = await find('[data-project-detail="p1"]');
    await find("[data-project-graph]", pane);

    const before = h.sent("GET", "/api/projects/p1").length;
    if (wide()) {
      const header = await find("[data-shell-header]");
      const actions = await find("[data-shell-header-actions]");
      const breadcrumb = await find("[data-project-breadcrumb]");
      const refresh = await find("[data-project-refresh]", actions);
      expect(refresh.closest("[data-shell-header]")).toBe(header);
      expect(refresh.closest("[data-shell-header-actions]")).toBe(actions);
      expect(pane.querySelector("[data-project-refresh]")).toBeNull();
      expect(refresh.getAttribute("aria-label")).toBe("Refresh project");
      const headerRect = header.getBoundingClientRect();
      const actionsRect = actions.getBoundingClientRect();
      const refreshRect = refresh.getBoundingClientRect();
      expect(actionsRect.right).toBeLessThanOrEqual(headerRect.right);
      expect(headerRect.right - actionsRect.right).toBeLessThanOrEqual(20);
      expect(refreshRect.left).toBeGreaterThan(breadcrumb.getBoundingClientRect().right);
      expect(headerRect.right - refreshRect.right).toBeLessThanOrEqual(24);
      tap(refresh);
    } else {
      expect($("[data-shell-header]")).toBeNull();
      const refresh = await find("[data-project-refresh]", pane);
      const header = refresh.closest("header");
      expect(header).not.toBeNull();
      expect(refresh.getAttribute("aria-label")).toBe("Refresh project");
      expect(header!.getBoundingClientRect().right - refresh.getBoundingClientRect().right).toBeLessThanOrEqual(24);
      tap(refresh);
    }
    await vi.waitFor(() => expect(h.sent("GET", "/api/projects/p1").length).toBe(before + 1));

    // Leaving Projects releases the topbar action registration (and unmounts the narrow detail header).
    tap($('[data-nav] [data-view="prs"]')!);
    await vi.waitFor(() => expect($("[data-project-refresh]")).toBeNull());
  });

  test("project status pill opens a dropdown and the options menu also changes status", async () => {
    const detail = makeDetail({ attention: [] });
    const data = {
      projects: [detail.project],
      projectDetails: { p1: detail },
    };
    h.mount(data, { hash: "#/projects/p1" });
    const pane = await find('[data-project-detail="p1"]');
    await find("[data-project-graph]", pane);

    const breadcrumb = await find("[data-project-breadcrumb]");
    const pill = await find("[data-project-status-pill]", breadcrumb);
    expect(pill.textContent).toContain("Open");
    tap(pill);
    const completed = await find('[data-project-status-option="completed"]');
    tap(completed);
    await vi.waitFor(() => expect(h.sent("PATCH", "/api/projects/p1")).toHaveLength(1));
    expect(h.sent("PATCH", "/api/projects/p1")[0]!.body).toEqual({ status: "completed" });
    await vi.waitFor(() => expect($("[data-project-status-pill]")?.textContent).toContain("Completed"));

    tap($("[data-project-menu-trigger]")!);
    const canceled = await find('[data-project-menu-status="canceled"]');
    tap(canceled);
    await vi.waitFor(() => expect(h.sent("PATCH", "/api/projects/p1")).toHaveLength(2));
    expect(h.sent("PATCH", "/api/projects/p1")[1]!.body).toEqual({ status: "canceled" });
    await vi.waitFor(() => expect($("[data-project-status-pill]")?.textContent).toContain("Canceled"));
  });

  test("long project descriptions show 250 characters with Show more", async () => {
    const longDescription = `${"a".repeat(250)}TAIL`;
    const detail = makeDetail({
      attention: [],
      project: projectSummary("p1", { title: "Atlas", description: longDescription, attention_count: 0 }),
    });
    const data = {
      projects: [detail.project],
      projectDetails: { p1: detail },
    };
    h.mount(data, { hash: "#/projects/p1" });
    const pane = await find('[data-project-detail="p1"]');
    await find("[data-project-graph]", pane);

    const description = await find("[data-project-description-text]", pane);
    expect(description.textContent).toBe(`${"a".repeat(250)}…`);
    expect(description.textContent).not.toContain("TAIL");
    const more = await find("[data-project-description-more]", pane);
    expect(more.textContent).toBe("Show more");
    tap(more);
    await vi.waitFor(() => expect($("[data-project-description-text]", pane)?.textContent).toBe(longDescription));
    expect($("[data-project-description-more]", pane)?.textContent).toBe("Show less");
    tap($("[data-project-description-more]", pane)!);
    await vi.waitFor(() => expect($("[data-project-description-text]", pane)?.textContent).toBe(`${"a".repeat(250)}…`));
  });

  test("project description edits in place, keeps drafts after blur, and saves or cancels explicitly", async () => {
    const detail = makeDetail({ attention: [] });
    const data = {
      projects: [detail.project],
      projectDetails: { p1: detail },
    };
    h.mount(data, { hash: "#/projects/p1" });
    const pane = await find('[data-project-detail="p1"]');
    await find("[data-project-graph]", pane);

    expect($("[data-project-description-input]", pane)).toBeNull();
    expect($("[data-project-description-text]", pane)?.textContent).toBe("Project graph work");

    // Double-click swaps the read-only text for a textarea.
    $("[data-project-description-text]", pane)!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    flush();
    const textarea = await vi.waitFor(() => {
      const el = $("[data-project-description-input]", pane) as HTMLTextAreaElement | null;
      expect(el).not.toBeNull();
      expect(document.activeElement).toBe(el);
      return el!;
    });
    expect(textarea.value).toBe("Project graph work");
    expect(textarea.getAttribute("aria-label")).toBe("Project description");
    typeInto(textarea, "Unsaved local draft");
    textarea.blur();
    flush();

    // Blur returns to the saved read-only text without patching, but keeps the draft locally.
    await vi.waitFor(() => expect($("[data-project-description-input]", pane)).toBeNull());
    expect($("[data-project-description-text]", pane)?.textContent).toBe("Project graph work");
    expect(h.sent("PATCH", "/api/projects/p1")).toHaveLength(0);

    // The … menu's Edit description resumes the local draft.
    tap($("[data-project-menu-trigger]")!);
    tap(await find("[data-project-menu-edit-description]"));
    const resumed = await vi.waitFor(() => {
      const el = $("[data-project-description-input]", pane) as HTMLTextAreaElement | null;
      expect(el).not.toBeNull();
      expect(el!.value).toBe("Unsaved local draft");
      expect(document.activeElement).toBe(el);
      return el!;
    });
    expect(resumed.value).toBe("Unsaved local draft");

    // Cancel clears the draft and returns to the saved text.
    tap($("[data-project-description-cancel]", pane)!);
    await vi.waitFor(() => expect($("[data-project-description-input]", pane)).toBeNull());
    expect($("[data-project-description-text]", pane)?.textContent).toBe("Project graph work");
    expect(h.sent("PATCH", "/api/projects/p1")).toHaveLength(0);

    $("[data-project-description-text]", pane)!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    flush();
    const fresh = await vi.waitFor(() => {
      const el = $("[data-project-description-input]", pane) as HTMLTextAreaElement | null;
      expect(el).not.toBeNull();
      expect(el!.value).toBe("Project graph work");
      return el!;
    });
    typeInto(fresh, "Updated description");
    tap($("[data-project-description-save]", pane)!);
    await vi.waitFor(() => expect(h.sent("PATCH", "/api/projects/p1")).toHaveLength(1));
    expect(h.sent("PATCH", "/api/projects/p1")[0]!.body).toEqual({ description: "Updated description" });
    await vi.waitFor(() => expect($("[data-project-description-input]", pane)).toBeNull());
    await vi.waitFor(() => expect($("[data-project-description-text]", pane)?.textContent).toBe("Updated description"));

    // Escape cancels the editor; Cmd/Ctrl+Enter saves it.
    $("[data-project-description-text]", pane)!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    flush();
    const escapeAttempt = await vi.waitFor(() => {
      const el = $("[data-project-description-input]", pane) as HTMLTextAreaElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    typeInto(escapeAttempt, "Discard via escape");
    escapeAttempt.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    flush();
    await vi.waitFor(() => expect($("[data-project-description-input]", pane)).toBeNull());
    expect($("[data-project-description-text]", pane)?.textContent).toBe("Updated description");
    expect(h.sent("PATCH", "/api/projects/p1")).toHaveLength(1);

    $("[data-project-description-text]", pane)!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    flush();
    const shortcut = await vi.waitFor(() => {
      const el = $("[data-project-description-input]", pane) as HTMLTextAreaElement | null;
      expect(el).not.toBeNull();
      expect(el!.value).toBe("Updated description");
      return el!;
    });
    typeInto(shortcut, "Saved via shortcut");
    shortcut.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    flush();
    await vi.waitFor(() => expect(h.sent("PATCH", "/api/projects/p1")).toHaveLength(2));
    expect(h.sent("PATCH", "/api/projects/p1")[1]!.body).toEqual({ description: "Saved via shortcut" });
    await vi.waitFor(() => expect($("[data-project-description-input]", pane)).toBeNull());
    expect($("[data-project-description-text]", pane)?.textContent).toBe("Saved via shortcut");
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

  test("embedded chats and node panels open inline with separate resizable widths on wide screens", async () => {
    if (!wide()) return;
    const detail = makeDetail();
    const s1 = session("s1", { title: "Active API session", cwd: "/work/api", project_id: "p1", project_origin: "attached" });
    const r1 = room("r1", { title: "Review room", cwd: "/work/api", project_id: "p1", project_origin: "attached" });
    const data = {
      sessions: [s1],
      rooms: [r1],
      prs: [openPr],
      projects: [detail.project],
      projectDetails: { p1: detail },
    };
    h.mount(data, { hash: "#/projects/p1", slots: withRooms });
    const pane = await find('[data-project-detail="p1"]');
    await find("[data-project-graph]", pane);

    // Clicking a session opens the embedded chat inline on the right.
    tap($('[data-project-node="session:s1"]', pane)!);
    const aside = await find('[data-project-node-panel][data-project-panel-kind="chat"]', pane);
    expect(aside.closest("[data-project-detail]")).toBe(pane);
    expect($('[role="dialog"]')).toBeNull();
    // Matching the left rail animation: width eases while the content slides and fades.
    expect(aside.dataset.open).toBe("true");
    expect(aside.className).toContain("transition-[width]");
    expect(aside.className).toContain("duration-300");
    const slide = $("[data-project-node-slide]", aside)!;
    expect(slide.className).toContain("transition-[opacity,transform]");
    expect(slide.className).toContain("opacity-100");
    expect(slide.className).toContain("translate-x-0");
    const sessionChat = await find('[data-session-chat="s1"]', aside);

    // Left project pane and right chat rail sit side by side without overlapping.
    const main = $("[data-project-main]", pane)!;
    await vi.waitFor(() => expect(aside.getBoundingClientRect().width).toBeGreaterThan(0));
    const mainRect = main.getBoundingClientRect();
    const asideRect = aside.getBoundingClientRect();
    expect(mainRect.width).toBeGreaterThan(0);
    expect(asideRect.left).toBeGreaterThanOrEqual(mainRect.right - 2);

    // Actions opens as a stacked inline rail beside the embedded chat, not an overlay panel.
    tap(await find("[data-chat-actions-trigger]", aside));
    const sessionActionsRail = await find("[data-chat-actions-rail]", aside);
    expect($('[role="dialog"]')).toBeNull();
    expect(sessionActionsRail.getAttribute("data-open")).toBe("true");
    expect($("[data-session-actions-content]", sessionActionsRail)).not.toBeNull();
    // Same eased width + content slide/fade animation as the Project session rail.
    expect(sessionActionsRail.className).toContain("transition-[width]");
    expect(sessionActionsRail.className).toContain("duration-300");
    expect(getComputedStyle(sessionActionsRail).transitionProperty).toContain("width");
    expect(getComputedStyle(sessionActionsRail).transitionDuration).toContain("0.3s");
    const sessionActionsSlide = $("[data-chat-actions-slide]", sessionActionsRail)!;
    expect(sessionActionsSlide.className).toContain("transition-[opacity,transform]");
    expect(sessionActionsSlide.className).toContain("opacity-100");
    expect(sessionActionsSlide.className).toContain("translate-x-0");
    const chatMain = $("[data-chat-main]", sessionChat)!;
    await vi.waitFor(() => expect(sessionActionsRail.getBoundingClientRect().width).toBeGreaterThan(0));
    expect(sessionActionsRail.getBoundingClientRect().left).toBeGreaterThanOrEqual(chatMain.getBoundingClientRect().right - 2);
    // Escape closes the actions rail first and leaves the Project session rail open.
    const sessionActionsTrigger = $("[data-chat-actions-trigger]", aside)!;
    sessionActionsTrigger.focus();
    sessionActionsTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    await vi.waitFor(() => expect(sessionActionsRail.getAttribute("data-open")).toBe("false"));
    expect($("[data-project-node-panel]", pane)).not.toBeNull();
    expect($('[data-session-chat="s1"]', aside)).not.toBeNull();
    expect(sessionActionsRail.style.width).toBe("0px");
    const closedSessionActionsSlide = $("[data-chat-actions-slide]", sessionActionsRail)!;
    expect(closedSessionActionsSlide.className).toContain("opacity-0");
    expect(closedSessionActionsSlide.className).toContain("translate-x-3");

    // With the actions rail closed, Escape continues and closes the session rail too.
    const composer = await find("textarea", sessionChat);
    composer.focus();
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    expect(aside.dataset.open).toBe("false");
    expect(aside.style.width).toBe("0px");
    await vi.waitFor(() => expect(aside.querySelector('[data-session-chat="s1"]')).toBeNull());

    // Switching to a room swaps the embedded chat in place.
    tap($('[data-project-node="room:r1"]', pane)!);
    await find('[data-room-chat="r1"]', aside);
    expect($$("[data-project-node-panel]")).toHaveLength(1);
    expect($('[data-session-chat="s1"]', aside)).toBeNull();

    // Rooms use the same stacked inline actions rail when embedded.
    tap(await find("[data-chat-actions-trigger]", aside));
    const roomActionsRail = await find("[data-chat-actions-rail]", aside);
    expect($('[role="dialog"]')).toBeNull();
    expect(roomActionsRail.getAttribute("data-open")).toBe("true");
    expect($("[data-room-actions-content]", roomActionsRail)).not.toBeNull();
    expect(roomActionsRail.className).toContain("transition-[width]");
    expect($("[data-chat-actions-slide]", roomActionsRail)!.className).toContain("transition-[opacity,transform]");
    const roomActionsTrigger = $("[data-chat-actions-trigger]", aside)!;
    roomActionsTrigger.focus();
    roomActionsTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    await vi.waitFor(() => expect(roomActionsRail.getAttribute("data-open")).toBe("false"));
    expect($("[data-project-node-panel]", pane)).not.toBeNull();
    expect($('[data-room-chat="r1"]', aside)).not.toBeNull();

    // Chat rail resize persists under CHAT_PANEL_WIDTH_KEY with chat limits.
    const handle = await find("[data-project-node-resize]", aside);
    const hostW = pane.getBoundingClientRect().width;
    const chatUpper = Math.max(340, Math.min(900, hostW - 260, Math.floor(hostW * 0.75)));
    const clampChat = (w: number) => Math.round(Math.max(340, Math.min(w, chatUpper)));
    const chatDefault = clampChat(Math.round(Math.max(420, Math.min(560, hostW * 0.52))));
    expect(aside.style.width).toBe(`${chatDefault}px`);

    dragHandle(handle, -60);
    const chatWidened = clampChat(chatDefault + 60);
    expect(aside.style.width).toBe(`${chatWidened}px`);
    expect(Number(localStorage.getItem(CHAT_PANEL_WIDTH_KEY))).toBe(chatWidened);
    expect(localStorage.getItem(NODE_PANEL_WIDTH_KEY)).toBeNull();

    // Switching to a PR node uses the node-panel width profile and NODE_PANEL_WIDTH_KEY.
    tap($(`[data-project-node="pr:${CSS.escape(PR_OPEN)}"]`, pane)!);
    await find(`[data-project-node-detail="pr:${CSS.escape(PR_OPEN)}"]`, aside);
    expect(aside.dataset.projectPanelKind).toBe("node");
    const nodeUpper = Math.max(280, Math.min(640, hostW - 320, Math.floor(hostW * 0.55)));
    const clampNode = (w: number) => Math.round(Math.max(280, Math.min(w, nodeUpper)));
    const nodeDefault = clampNode(Math.round(Math.max(300, Math.min(420, hostW * 0.38))));
    expect(aside.style.width).toBe(`${nodeDefault}px`);

    // Keyboard resizing on the separator (for node details).
    const nodeHandle = await find("[data-project-node-resize]", aside);
    nodeHandle.focus();
    nodeHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    flush();
    const afterLeft = clampNode(nodeDefault + 16);
    expect(aside.style.width).toBe(`${afterLeft}px`);
    expect(Number(localStorage.getItem(NODE_PANEL_WIDTH_KEY))).toBe(afterLeft);

    nodeHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    flush();
    expect(aside.style.width).toBe(`${clampNode(afterLeft - 16)}px`);

    nodeHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    flush();
    expect(aside.style.width).toBe("280px");
    expect(localStorage.getItem(NODE_PANEL_WIDTH_KEY)).toBe("280");

    nodeHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    flush();
    expect(parseFloat(aside.style.width)).toBe(clampNode(nodeUpper));

    nodeHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "0", bubbles: true }));
    flush();
    expect(aside.style.width).toBe(`${nodeDefault}px`);
    expect(localStorage.getItem(NODE_PANEL_WIDTH_KEY)).toBeNull();

    // Escape closes the node details panel when focus is on its resize handle.
    nodeHandle.focus();
    nodeHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    expect(aside.dataset.open).toBe("false");
    expect(aside.style.width).toBe("0px");
    const closedSlide = $("[data-project-node-slide]", aside)!;
    expect(closedSlide.className).toContain("opacity-0");
    expect(closedSlide.className).toContain("translate-x-3");
    await vi.waitFor(() => expect(aside.querySelector("[data-project-node-detail]")).toBeNull());

    // Double-click resets chat width too.
    tap($('[data-project-node="session:s1"]', pane)!);
    const reopenedAside = await find('[data-project-node-panel][data-project-panel-kind="chat"]', pane);
    await find('[data-session-chat="s1"]', reopenedAside);
    expect(reopenedAside.style.width).toBe(`${chatWidened}px`);
    const chatHandle = await find("[data-project-node-resize]", reopenedAside);
    chatHandle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    flush();
    expect(localStorage.getItem(CHAT_PANEL_WIDTH_KEY)).toBeNull();
    expect(reopenedAside.style.width).toBe(`${chatDefault}px`);

    // Clicking "Open in Sessions" navigates to the full session view.
    tap(await find("[data-project-panel-open-full]", reopenedAside));
    await vi.waitFor(() => expect(location.hash).toBe("#/session/s1"));
  });

  test("restores and clamps persisted inline chat and node panel widths on mount", async () => {
    if (!wide()) return;
    localStorage.setItem(CHAT_PANEL_WIDTH_KEY, "9999");
    localStorage.setItem(NODE_PANEL_WIDTH_KEY, "9999");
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
    const chatUpper = Math.max(340, Math.min(900, hostW - 260, Math.floor(hostW * 0.75)));
    expect(parseFloat(aside.style.width)).toBe(Math.round(chatUpper));

    tap($(`[data-project-node="pr:${CSS.escape(PR_OPEN)}"]`, pane)!);
    await find(`[data-project-node-detail="pr:${CSS.escape(PR_OPEN)}"]`, aside);
    const nodeUpper = Math.max(280, Math.min(640, hostW - 320, Math.floor(hostW * 0.55)));
    expect(parseFloat(aside.style.width)).toBe(Math.round(nodeUpper));
  });

  test("phone opens sessions in a full-screen overlay while PR nodes stay in a bottom sheet", async () => {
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
    const cover = await find('[data-project-chat-cover="session:s1"]');
    expect(cover.querySelector('[data-session-chat="s1"]')).not.toBeNull();
    expect($('[role="dialog"]')).toBeNull();
    expect($("[data-project-node-panel]")).toBeNull();
    closeTopPanel();
    await vi.waitFor(() => expect($('[data-project-chat-cover="session:s1"]')).toBeNull());

    tap($(`[data-project-node="pr:${CSS.escape(PR_OPEN)}"]`, pane)!);
    const panel = await find(`[data-project-node-detail="pr:${CSS.escape(PR_OPEN)}"]`);
    expect($('[role="dialog"]')).not.toBeNull();
    expect(panel.closest('[role="dialog"]')).not.toBeNull();
    closeTopPanel();
    await vi.waitFor(() => expect($(`[data-project-node-detail="pr:${CSS.escape(PR_OPEN)}"]`)).toBeNull());
  });

  test("creating a room in a completed project also asks to reopen first", async () => {
    const detail = makeDetail({
      project: projectSummary("p1", { title: "Atlas", status: "completed", attention_count: 0 }),
      attention: [],
    });
    const createdRoom = room("r-new", {
      title: "Fresh room",
      cwd: "/work/api",
      project_id: "p1",
      project_origin: "created",
    });
    const rooms: ReturnType<typeof room>[] = [];
    const projectDetails: Record<string, ProjectDetail> = { p1: detail };
    const data = {
      sessions: [session("s1", { cwd: "/work/api" })],
      rooms,
      projects: [detail.project],
      projectDetails,
      handle: (req: { method: string; path: string }) => {
        if (req.method === "POST" && req.path === "/api/rooms") {
          rooms.push(createdRoom);
          projectDetails.p1 = {
            ...detail,
            rooms: [
              ...detail.rooms,
              projectRoomNode("r-new", {
                name: "Fresh room",
                cwd: "/work/api",
                member_count: 0,
                project_origin: "created",
              }),
            ],
          };
          return createdRoom;
        }
        return undefined;
      },
    };
    h.mount(data, { hash: "#/projects/p1", slots: withRooms });
    const pane = await find('[data-project-detail="p1"]');
    await find("[data-project-graph]", pane);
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
    await vi.waitFor(() => expect($("[data-new-session]")).toBeNull());

    // Stays on the project and opens the created room in the Project right rail.
    expect(location.hash).toBe("#/projects/p1");
    await find('[data-room-chat="r-new"]');
    if (wide()) {
      const aside = await find('[data-project-node-panel][data-project-panel-kind="chat"]');
      await vi.waitFor(() => expect(aside.textContent).toContain("Fresh room"));
    } else {
      const cover = await find('[data-project-chat-cover="room:r-new"]');
      expect(cover.querySelector('[data-room-chat="r-new"]')).not.toBeNull();
    }
  });
});
