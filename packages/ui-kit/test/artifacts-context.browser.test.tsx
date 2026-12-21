import { describe, expect, test, vi } from "vitest";
import "../../../apps/desktop-ui/src/index.css";
import { LeashShell } from "../src/app/LeashApp";
import type {
  ArtifactSummary,
  ProjectDetail,
  ProjectSessionNode,
  RoomDetail,
  SessionDetail,
  SessionSummary,
} from "../src/daemon/generated/protocol";
import { artifactsShellView } from "../src/features/artifacts/view";
import { projectsShellView } from "../src/features/projects/view";
import { roomsSlot } from "../src/features/rooms/RoomDetailPane";
import { sessionsShellView } from "../src/features/sessions/SessionsView";
import { projectSummary, room, session } from "./fixtures";
import {
  $,
  $$,
  button,
  mountAdmin,
  openStream,
  tap,
  useAdminTestEnv,
  waitFor,
  wide,
  type Routes,
} from "./helpers-admin";

useAdminTestEnv();

async function find(selector: string, root?: ParentNode): Promise<HTMLElement> {
  return vi.waitFor(() => {
    const el = root ? root.querySelector<HTMLElement>(selector) : document.querySelector<HTMLElement>(selector);
    expect(el, selector).not.toBeNull();
    return el!;
  });
}

function artifact(id: string, extra: Partial<ArtifactSummary> = {}): ArtifactSummary {
  return {
    id,
    title: `Artifact ${id}`,
    kind: "html",
    mime_type: "text/html",
    original_filename: null,
    size_bytes: 1024,
    sha256: "0".repeat(64),
    agent: "claude",
    session_id: null,
    room_id: null,
    project_id: null,
    external_session_id: null,
    session_title: null,
    room_title: null,
    created_at: 1,
    url: `/artifacts/${id}`,
    ...extra,
  };
}

function projectDetailFor(project: ReturnType<typeof projectSummary>, extra: Partial<ProjectDetail> = {}): ProjectDetail {
  return {
    project,
    sessions: [],
    rooms: [],
    prs: [],
    repos: [],
    attention: [],
    artifacts: [],
    ...extra,
  };
}

function projectSessionNode(sessionId: string, extra: Partial<ProjectSessionNode> = {}): ProjectSessionNode {
  return {
    session_id: sessionId,
    agent: "claude",
    title: sessionId,
    cwd: "/work/api",
    worktree_path: null,
    worktree_branch: null,
    status: "idle",
    project_origin: "attached",
    archived_at: null,
    repo_keys: [],
    created_at: 0,
    updated_at: 0,
    ...extra,
  } as ProjectSessionNode;
}

function ContextShell() {
  return <LeashShell views={[sessionsShellView(), projectsShellView(), artifactsShellView()]} />;
}

function mountContext(hash: string, routes: Routes = {}, sessions: SessionSummary[] = [], projects: ReturnType<typeof projectSummary>[] = [], projectDetails: Record<string, ProjectDetail> = {}) {
  history.replaceState(null, "", hash);
  return mountAdmin(() => <ContextShell />, {
    routes,
    sessions,
    projects,
    projectDetails,
    slots: { rooms: roomsSlot({ openBotsManager: () => {} }) },
  });
}

const SESSION_ID = "s1";
const ROOM_ID = "r1";
const PROJECT_ID = "p1";

const SESSION_SUMMARY = session(SESSION_ID, { title: "Report session", cwd: "/work/report", agent: "claude" });
const ROOM_SUMMARY = room(ROOM_ID, { title: "Design room", cwd: "/work/design", members: [] });

const HTML_ARTIFACT = artifact("a-html", {
  title: "Quarterly report",
  kind: "html",
  mime_type: "text/html",
  size_bytes: 2048,
  session_id: SESSION_ID,
  session_title: "Report session",
  created_at: 300,
});

const IMAGE_ARTIFACT = artifact("a-img", {
  title: "Chart screenshot",
  kind: "image",
  mime_type: "image/png",
  size_bytes: 15_360,
  session_id: SESSION_ID,
  session_title: "Report session",
  created_at: 200,
});

const MARKDOWN_ARTIFACT = artifact("a-md", {
  title: "Design notes",
  kind: "markdown",
  mime_type: "text/markdown",
  size_bytes: 1024,
  room_id: ROOM_ID,
  room_title: "Design room",
  created_at: 250,
});

const FILE_ARTIFACT = artifact("a-file", {
  title: "Archive.zip",
  kind: "file",
  mime_type: "application/octet-stream",
  size_bytes: 3072,
  room_id: ROOM_ID,
  room_title: "Design room",
  created_at: 150,
});

const VIDEO_ARTIFACT = artifact("a-video", {
  title: "Room preview",
  kind: "video",
  mime_type: "video/mp4",
  size_bytes: 5 * 1024 * 1024,
  room_id: ROOM_ID,
  room_title: "Design room",
  created_at: 100,
});

function openActions() {
  if (wide()) {
    tap($("[data-chat-actions-trigger]")!);
  } else {
    const trigger =
      $('[data-room-chat] [data-session-drawer-trigger="true"]') ??
      $('[data-session-chat] [data-session-drawer-trigger="true"]');
    expect(trigger).not.toBeNull();
    tap(trigger!);
  }
}

describe("artifacts contextual integration", () => {
  test("session actions rail/drawer lists artifacts and opens the viewer without inline chat cards", async () => {
    const detail: SessionDetail = {
      session: SESSION_SUMMARY,
      timeline: [],
      approvals: [],
      elicitations: [],
      queued_prompts: [],
      todos: null,
      artifacts: [HTML_ARTIFACT, IMAGE_ARTIFACT],
    };
    const routes: Routes = {
      [`GET /api/sessions/${SESSION_ID}`]: detail,
      "GET /api/artifacts": { artifacts: [HTML_ARTIFACT, IMAGE_ARTIFACT], total_bytes: 17_408 },
    };
    mountContext(`#/session/${SESSION_ID}`, routes, [SESSION_SUMMARY]);

    const main = await find(`[data-session-chat="${SESSION_ID}"] [data-chat-main]`);
    // Q6: no inline artifact cards in the chat timeline.
    expect($("[data-artifact-row]", main)).toBeNull();
    expect($("[data-session-artifacts]", main)).toBeNull();

    openActions();
    const section = await find("[data-session-artifacts]");
    await vi.waitFor(() =>
      expect($$("[data-artifact-row]", section).map((row) => row.dataset.artifactRow)).toEqual(["a-html", "a-img"]),
    );
    expect($("[data-artifacts-count]", section)?.textContent).toBe("2");

    const htmlRow = $('[data-artifact-row="a-html"]', section)!;
    expect(htmlRow.textContent).toContain("Quarterly report");
    expect(htmlRow.textContent).toContain("HTML");
    expect(htmlRow.textContent).toContain("2.0 KB");
    expect($('[data-phosphor-icon="code"]', htmlRow)).not.toBeNull();

    const imageRow = $('[data-artifact-row="a-img"]', section)!;
    expect(imageRow.textContent).toContain("Chart screenshot");
    expect(imageRow.textContent).toContain("Image");
    expect(imageRow.textContent).toContain("15.0 KB");
    expect($('[data-phosphor-icon="image"]', imageRow)).not.toBeNull();

    tap(htmlRow);
    await vi.waitFor(() => expect(location.hash).toBe("#/artifacts/a-html"));
    await find('[data-artifact-viewer="a-html"]');
    await waitFor(() => expect($("[data-session-artifacts]")).toBeNull());
  });

  test("room actions rail/drawer lists artifacts and opens the viewer without inline chat cards", async () => {
    const summary = ROOM_SUMMARY;
    const detail: RoomDetail = {
      room: summary,
      messages: [],
      approvals: [],
      elicitations: [],
      artifacts: [MARKDOWN_ARTIFACT, FILE_ARTIFACT],
    };
    const routes: Routes = {
      "GET /api/rooms": [summary],
      [`GET /api/rooms/${ROOM_ID}`]: detail,
      "GET /api/artifacts": { artifacts: [MARKDOWN_ARTIFACT, FILE_ARTIFACT], total_bytes: 4096 },
    };
    mountContext(`#/room/${ROOM_ID}`, routes);

    await find(`[data-room-chat="${ROOM_ID}"] [data-room-log]`);
    const main = await find(`[data-room-chat="${ROOM_ID}"] [data-chat-main]`);
    expect($("[data-artifact-row]", main)).toBeNull();
    expect($("[data-room-artifacts]", main)).toBeNull();

    openActions();
    const section = await find("[data-room-artifacts]");
    await vi.waitFor(() =>
      expect($$("[data-artifact-row]", section).map((row) => row.dataset.artifactRow)).toEqual(["a-md", "a-file"]),
    );
    expect($("[data-artifacts-count]", section)?.textContent).toBe("2");

    const mdRow = $('[data-artifact-row="a-md"]', section)!;
    expect(mdRow.textContent).toContain("Design notes");
    expect(mdRow.textContent).toContain("Markdown");
    expect(mdRow.textContent).toContain("1.0 KB");
    expect($('[data-phosphor-icon="file"]', mdRow)).not.toBeNull();

    const fileRow = $('[data-artifact-row="a-file"]', section)!;
    expect(fileRow.textContent).toContain("Archive.zip");
    expect(fileRow.textContent).toContain("File");
    expect(fileRow.textContent).toContain("3.0 KB");

    tap(fileRow);
    await vi.waitFor(() => expect(location.hash).toBe("#/artifacts/a-file"));
    await find('[data-artifact-viewer="a-file"]');
    await waitFor(() => expect($("[data-room-artifacts]")).toBeNull());
  });

  test("project detail shows the Artifacts stat card and dedicated list, refreshing on artifacts_changed", async () => {
    const project = projectSummary(PROJECT_ID, { title: "Atlas", artifact_count: 2, session_count: 1 });
    const detail = projectDetailFor(project, {
      sessions: [projectSessionNode(SESSION_ID, { title: "Report session", cwd: "/work/report" })],
      artifacts: [HTML_ARTIFACT, VIDEO_ARTIFACT],
    });
    const routes: Routes = {
      "GET /api/artifacts": { artifacts: [HTML_ARTIFACT, VIDEO_ARTIFACT], total_bytes: 17_408 },
    };
    mountContext(`#/projects/${PROJECT_ID}`, routes, [], [project], { [PROJECT_ID]: detail });

    const pane = await find(`[data-project-detail="${PROJECT_ID}"]`);
    await find("[data-project-graph]", pane);
    const stat = $('[data-project-stat="artifacts"]', pane)!;
    expect(stat.textContent).toContain("Artifacts");
    expect(stat.textContent).toContain("2");

    const section = $("[data-project-artifacts]", pane)!;
    expect($("[data-project-graph] [data-project-artifacts]", pane)).toBeNull();
    await vi.waitFor(() =>
      expect($$("[data-artifact-row]", section).map((row) => row.dataset.artifactRow)).toEqual(["a-html", "a-video"]),
    );
    expect($("[data-artifacts-count]", section)?.textContent).toBe("2");

    const htmlRow = $('[data-artifact-row="a-html"]', section)!;
    expect(htmlRow.textContent).toContain("Quarterly report");
    expect(htmlRow.textContent).toContain("HTML");
    expect(htmlRow.textContent).toContain("Session");
    expect(htmlRow.textContent).toContain("2.0 KB");
    expect($('[data-phosphor-icon="code"]', htmlRow)).not.toBeNull();

    const videoRow = $('[data-artifact-row="a-video"]', section)!;
    expect(videoRow.textContent).toContain("Room preview");
    expect(videoRow.textContent).toContain("Video");
    expect(videoRow.textContent).toContain("Room");
    expect(videoRow.textContent).toContain("5.0 MB");
    expect($('[data-phosphor-icon="play"]', videoRow)).not.toBeNull();

    // A newly published artifact arrives through artifacts_changed and refreshes the open detail.
    const ws = await openStream();
    const added = artifact("a-added", {
      title: "Fresh report",
      kind: "markdown",
      mime_type: "text/markdown",
      size_bytes: 512,
      project_id: PROJECT_ID,
      created_at: 400,
    });
    detail.artifacts = [...detail.artifacts, added];
    detail.project.artifact_count = 3;
    project.artifact_count = 3;
    ws.emit({ type: "artifacts_changed" });
    await vi.waitFor(() => expect($('[data-project-artifacts] [data-artifact-row="a-added"]')).not.toBeNull());
    await vi.waitFor(() => expect($('[data-project-stat="artifacts"]', pane)?.textContent).toContain("3"));
    expect($("[data-artifacts-count]", pane)?.textContent).toBe("3");

    tap($('[data-project-artifacts] [data-artifact-row="a-html"]')!);
    await vi.waitFor(() => expect(location.hash).toBe("#/artifacts/a-html"));
  });

  test("detach preview lists artifacts that will lose their project link", async () => {
    const project = projectSummary(PROJECT_ID, { title: "Atlas", artifact_count: 1, session_count: 1 });
    const detail = projectDetailFor(project, {
      sessions: [projectSessionNode(SESSION_ID, { title: "Report session", cwd: "/work/report" })],
      artifacts: [HTML_ARTIFACT],
    });
    const attachedSession = session(SESSION_ID, {
      title: "Report session",
      cwd: "/work/report",
      agent: "claude",
      project_id: PROJECT_ID,
      project_origin: "attached",
    });
    const sessionDetail: SessionDetail = {
      session: attachedSession,
      timeline: [],
      approvals: [],
      elicitations: [],
      queued_prompts: [],
      todos: null,
      artifacts: [],
    };
    const routes: Routes = {
      [`GET /api/sessions/${SESSION_ID}`]: sessionDetail,
      [`GET /api/projects/${PROJECT_ID}/detach-preview`]: {
        can_detach: true,
        reason: null,
        affected_prs: [],
        affected_artifacts: [HTML_ARTIFACT],
      },
      "GET /api/artifacts": { artifacts: [HTML_ARTIFACT], total_bytes: 2048 },
    };
    mountContext(`#/projects/${PROJECT_ID}`, routes, [attachedSession], [project], { [PROJECT_ID]: detail });

    const pane = await find(`[data-project-detail="${PROJECT_ID}"]`);
    await find("[data-project-graph]", pane);
    tap($('[data-project-node="session:s1"]', pane)!);
    const chat = await find(`[data-session-chat="${SESSION_ID}"]`);
    if (wide()) {
      tap($("[data-project-panel-detach]", pane)!);
    } else {
      tap($('[data-session-drawer-trigger="true"]', chat)!);
      const actions = await find('[data-session-actions-content="true"]');
      tap(button("Detach from project", actions));
    }

    const dialog = await find("[data-detach-dialog]");
    const affected = await find(`[data-detach-affected-artifact="${HTML_ARTIFACT.id}"]`, dialog);
    expect(affected.textContent).toContain("Quarterly report");
    expect(affected.textContent).toContain("HTML");
    expect(affected.textContent).toContain("2.0 KB");
    expect($("[data-detach-affected-artifacts]", dialog)?.textContent).toContain("1 artifact");
  });
});
