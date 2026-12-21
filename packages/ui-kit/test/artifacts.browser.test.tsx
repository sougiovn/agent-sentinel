import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { createComponent, flush } from "solid-js";
import { LeashProviders, LeashShell } from "../src/app/LeashApp";
import { createDaemonConnection } from "../src/daemon/connection";
import type { ArtifactSummary, RoomSummary } from "../src/daemon/generated/protocol";
import { artifactsShellView } from "../src/features/artifacts/view";
import type { Platform } from "../src/platform";
import {
  FakeWebSocket,
  fakeDaemonFetch,
  fakePlatform,
  type FakeDaemonOptions,
  type FakeRequest,
} from "./fake-daemon";
import { artifact, projectSummary, room, session } from "./fixtures";
import {
  $,
  $$,
  button,
  choose,
  detail,
  expectLayout,
  find,
  tap,
  typeInto,
  wide,
} from "./helpers-work";

const HEX_A = "a".repeat(32);
const HEX_M = "b".repeat(32);
const HEX_I = "c".repeat(32);
const HEX_V = "d".repeat(32);
const HEX_F = "e".repeat(32);

const ARTIFACTS: ArtifactSummary[] = [
  artifact(HEX_A, {
    title: "Quarterly report",
    kind: "html",
    mime_type: "text/html; charset=utf-8",
    size_bytes: 2048,
    created_at: Date.now() - 60_000,
    agent: "claude",
    session_id: "s1",
    session_title: "Alpha",
    room_id: "r1",
    room_title: "Design",
    project_id: "p1",
  }),
  artifact(HEX_M, {
    title: "Release notes",
    kind: "markdown",
    mime_type: "text/html; charset=utf-8",
    original_filename: "notes.md",
    size_bytes: 1024,
    created_at: Date.now() - 120_000,
    agent: "codex",
  }),
  artifact(HEX_I, {
    title: "Architecture chart",
    kind: "image",
    mime_type: "image/png",
    original_filename: "chart.png",
    size_bytes: 4096,
    created_at: Date.now() - 180_000,
    agent: "claude",
  }),
  artifact(HEX_V, {
    title: "Demo clip",
    kind: "video",
    mime_type: "video/mp4",
    original_filename: "demo.mp4",
    size_bytes: 8192,
    created_at: Date.now() - 240_000,
    agent: "opencode",
  }),
  artifact(HEX_F, {
    title: "Bundle archive",
    kind: "file",
    mime_type: "application/zip",
    original_filename: "bundle.zip",
    size_bytes: 512,
    created_at: Date.now() - 300_000,
    agent: "agy",
  }),
];

let container: HTMLDivElement;
let dispose: (() => void) | undefined;
let requests: FakeRequest[] = [];
const copied: string[] = [];
const opened: string[] = [];

function ArtifactsShell() {
  const views = [artifactsShellView()];
  return createComponent(LeashShell, { views });
}

function mount(options: {
  artifacts?: ArtifactSummary[];
  sessions?: FakeDaemonOptions["sessions"];
  rooms?: FakeDaemonOptions["rooms"];
  projects?: FakeDaemonOptions["projects"];
  hash?: string;
  platform?: Partial<Platform>;
  handle?: FakeDaemonOptions["handle"];
} = {}) {
  const artifacts = options.artifacts ?? ARTIFACTS;
  if (options.hash) history.replaceState(null, "", options.hash);
  const platform = fakePlatform({
    copyText: async (text) => void copied.push(text),
    openExternal: async (url) => void opened.push(url),
    ...options.platform,
  });
  const rawFetch = fakeDaemonFetch({
    artifacts,
    sessions: options.sessions ?? [session("s1", { title: "Alpha", project_id: "p1" })],
    rooms: options.rooms,
    projects: options.projects ?? [projectSummary("p1", { title: "Platform" })],
    requests,
    handle: options.handle,
  });
  // The PWA's dev/proxy setup strips its basePath before the daemon sees the request.
  const prefix = (options.platform?.basePath ?? "").replace(/\/+$/, "");
  const fetchImpl: typeof globalThis.fetch = (input, init) => {
    const raw = String(input);
    if (prefix && raw.startsWith(prefix)) return rawFetch(raw.slice(prefix.length), init);
    return rawFetch(input, init);
  };
  const connection = createDaemonConnection({ ...platform, fetch: fetchImpl });
  dispose = render(
    () =>
      createComponent(LeashProviders, {
        platform,
        connection,
        get children() {
          return createComponent(ArtifactsShell, {});
        },
      }),
    container,
  );
}

const ids = () => $$("[data-artifact-list] [data-artifact-id]").map((el) => el.dataset.artifactId);
const deletes = () => requests.filter((r) => r.method === "DELETE" && r.path.startsWith("/api/artifacts/"));
const viewer = (id: string) => $(`[data-artifact-viewer="${CSS.escape(id)}"]`);

beforeEach(() => {
  requests = [];
  copied.length = 0;
  opened.length = 0;
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  container = document.createElement("div");
  container.style.height = "100vh";
  container.style.display = "flex";
  container.style.flexDirection = "column";
  document.body.appendChild(container);
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  container.remove();
  vi.unstubAllGlobals();
  history.replaceState(null, "", location.pathname + location.search);
});

describe("artifacts view", () => {
  test("lists artifacts with total disk usage and filters by search, kind and context", async () => {
    mount({ hash: "#/artifacts" });
    await vi.waitFor(() => expect(ids()).toHaveLength(5));
    expect(ids()).toEqual([HEX_A, HEX_M, HEX_I, HEX_V, HEX_F]);
    const total = await find("[data-artifact-total-bytes]");
    expect(total.dataset.artifactTotalBytes).toBe("15872");
    expect(total.textContent).toContain("15.5 KB");
    expect($("[data-artifact-list]")!.textContent).toContain("Quarterly report");
    expect($("[data-artifact-list]")!.textContent).toContain("HTML");

    const search = $('[data-artifact-search]') as HTMLInputElement;
    typeInto(search, "release");
    await vi.waitFor(() => expect(ids()).toEqual([HEX_M]));
    typeInto(search, "bundle.zip");
    await vi.waitFor(() => expect(ids()).toEqual([HEX_F]));
    typeInto(search, "nothing-matches-this");
    await vi.waitFor(() => expect($("[data-artifact-list]")!.textContent).toContain("No artifacts match"));
    typeInto(search, "");
    await vi.waitFor(() => expect(ids()).toHaveLength(5));

    tap($('[data-artifact-kind-filter="image"]')!);
    await vi.waitFor(() => expect(ids()).toEqual([HEX_I]));
    expect($('[data-artifact-kind-filter="image"]')!.getAttribute("aria-pressed")).toBe("true");
    tap($('[data-artifact-kind-filter="markdown"]')!);
    await vi.waitFor(() => expect(ids()).toEqual([HEX_M]));
    tap($('[data-artifact-kind-filter="all"]')!);
    await vi.waitFor(() => expect(ids()).toHaveLength(5));

    const contextFilter = $('[data-artifact-context-filter]') as HTMLSelectElement;
    choose(contextFilter, "session:s1");
    await vi.waitFor(() => expect(ids()).toEqual([HEX_A]));
    choose(contextFilter, "project:p1");
    await vi.waitFor(() => expect(ids()).toEqual([HEX_A]));
    choose(contextFilter, "");
    await vi.waitFor(() => expect(ids()).toHaveLength(5));

    expect(url("GET", "/api/artifacts")).toBe(true);
    const listCalls = requests.filter((r) => r.method === "GET" && r.path === "/api/artifacts");
    expect(listCalls.some((r) => r.query.get("q") === "release")).toBe(true);
    expect(listCalls.some((r) => r.query.get("kind") === "image")).toBe(true);
    expect(listCalls.some((r) => r.query.get("session_id") === "s1")).toBe(true);
    expect(listCalls.some((r) => r.query.get("project_id") === "p1")).toBe(true);
  });

  test("debounces search typing into one server request for the final value", async () => {
    mount({ hash: "#/artifacts" });
    await vi.waitFor(() => expect(ids()).toHaveLength(5));
    const search = $("[data-artifact-search]") as HTMLInputElement;
    for (const value of ["rel", "rele", "release"]) {
      search.value = value;
      search.dispatchEvent(new InputEvent("input", { bubbles: true }));
    }
    flush();
    await vi.waitFor(() => expect(ids()).toEqual([HEX_M]));
    const searchCalls = requests
      .filter((r) => r.method === "GET" && r.path === "/api/artifacts" && r.query.has("q"))
      .map((r) => r.query.get("q"));
    expect(searchCalls).toEqual(["release"]);
  });

  test(wide() ? "selecting an artifact shows it beside the list" : "selecting an artifact pushes its detail", async () => {
    mount({ hash: "#/artifacts" });
    await vi.waitFor(() => expect(ids()).toHaveLength(5));
    tap($(`[data-artifact-id="${HEX_A}"]`)!);
    const pane = await find(`[data-split-detail] [data-artifact-viewer="${HEX_A}"]`);
    expect(location.hash).toBe(`#/artifacts/${HEX_A}`);
    expectLayout("[data-artifact-list]");
    if (!wide()) {
      tap($('button[aria-label="Back"]', pane)!);
      await vi.waitFor(() => expect(detail()).toBeNull());
      expect(location.hash).toBe("#/artifacts");
    }
  });

  test("renders HTML in a sandboxed iframe and never uses srcdoc", async () => {
    mount({ hash: `#/artifacts/${HEX_A}` });
    const pane = await find(`[data-artifact-viewer="${HEX_A}"]`);
    const iframe = $("iframe", pane) as HTMLIFrameElement;
    expect(iframe).not.toBeNull();
    expect(iframe.dataset.artifactIframe).toBe(HEX_A);
    expect(iframe.getAttribute("sandbox")).toBe(
      "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox",
    );
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(iframe.hasAttribute("srcdoc")).toBe(false);
    expect(iframe.getAttribute("src")).toBe(`http://daemon.test/artifacts/${HEX_A}/embed`);

    // Context chips link to the origin session, room and project.
    expect($(`[data-artifact-session="s1"]`, pane)).not.toBeNull();
    expect($(`[data-artifact-room="r1"]`, pane)).not.toBeNull();
    expect($(`[data-artifact-project="p1"]`, pane)).not.toBeNull();
  });

  test("renders Markdown in the same sandboxed iframe embed route", async () => {
    mount({ hash: `#/artifacts/${HEX_M}` });
    const pane = await find(`[data-artifact-viewer="${HEX_M}"]`);
    const iframe = $("iframe", pane) as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe(
      "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox",
    );
    expect(iframe.hasAttribute("srcdoc")).toBe(false);
    expect(iframe.getAttribute("src")).toBe(`http://daemon.test/artifacts/${HEX_M}/embed`);
  });

  test("builds preview URLs from the active connection and PWA basePath", async () => {
    mount({
      hash: `#/artifacts/${HEX_A}`,
      platform: {
        basePath: "/apps/leash/",
        localDaemon: async () => ({ baseUrl: "", token: null }),
      },
    });
    const pane = await find(`[data-artifact-viewer="${HEX_A}"]`);
    const iframe = $("iframe", pane) as HTMLIFrameElement;
    expect(iframe.getAttribute("src")).toBe(`/apps/leash/artifacts/${HEX_A}/embed`);
    expect($('[data-artifact-action="download"]', pane)?.getAttribute("href")).toBe(
      `/apps/leash/artifacts/${HEX_A}/download`,
    );
  });

  test("opens the viewer actions: full screen, copy link and download", async () => {
    mount({ hash: `#/artifacts/${HEX_A}` });
    const pane = await find(`[data-artifact-viewer="${HEX_A}"]`);
    const direct = `http://daemon.test/artifacts/${HEX_A}`;
    expect($('[data-artifact-action="download"]', pane)?.getAttribute("href")).toBe(`${direct}/download`);

    tap(button("Open in full screen", pane));
    await vi.waitFor(() => expect(opened).toEqual([direct]));

    tap(button("Copy link", pane));
    await vi.waitFor(() => expect(copied).toEqual([direct]));
    await vi.waitFor(() => expect(button(/Copied/, pane)).toBeDefined());
  });

  test("PWA root base path copies and opens an absolute artifact link", async () => {
    mount({
      hash: `#/artifacts/${HEX_A}`,
      platform: {
        basePath: "/",
        localDaemon: async () => ({ baseUrl: "", token: null }),
      },
    });
    const pane = await find(`[data-artifact-viewer="${HEX_A}"]`);
    const expected = `${location.origin}/artifacts/${HEX_A}`;
    expect($("iframe", pane)?.getAttribute("src")).toBe(`/artifacts/${HEX_A}/embed`);

    tap(button("Copy link", pane));
    await vi.waitFor(() => expect(copied).toEqual([expected]));

    tap(button("Open in full screen", pane));
    await vi.waitFor(() => expect(opened).toEqual([expected]));
  });

  test("PWA subpath base path copies and opens an absolute artifact link", async () => {
    mount({
      hash: `#/artifacts/${HEX_A}`,
      platform: {
        basePath: "/apps/leash/",
        localDaemon: async () => ({ baseUrl: "", token: null }),
      },
    });
    const pane = await find(`[data-artifact-viewer="${HEX_A}"]`);
    const expected = `${location.origin}/apps/leash/artifacts/${HEX_A}`;
    expect($("iframe", pane)?.getAttribute("src")).toBe(`/apps/leash/artifacts/${HEX_A}/embed`);

    tap(button("Copy link", pane));
    await vi.waitFor(() => expect(copied).toEqual([expected]));

    tap(button("Open in full screen", pane));
    await vi.waitFor(() => expect(opened).toEqual([expected]));
  });

  test("deep-links artifacts outside the loaded list via GET /api/artifacts/{id}", async () => {
    mount({
      hash: `#/artifacts/${HEX_A}`,
      artifacts: ARTIFACTS,
      handle: (req) => {
        if (req.method === "GET" && req.path === "/api/artifacts") {
          return { artifacts: ARTIFACTS.slice(1), total_bytes: 13_824 };
        }
        return undefined;
      },
    });
    const pane = await find(`[data-artifact-viewer="${HEX_A}"]`);
    expect($("iframe", pane)?.getAttribute("src")).toBe(`http://daemon.test/artifacts/${HEX_A}/embed`);
    expect(requests.some((r) => r.method === "GET" && r.path === `/api/artifacts/${HEX_A}`)).toBe(true);
  });

  test("shows a missing message when a deep-linked artifact returns 404", async () => {
    const missingId = "f".repeat(32);
    mount({ hash: `#/artifacts/${missingId}` });
    await find(`[data-artifact-detail-missing="${missingId}"]`);
    await vi.waitFor(() =>
      expect($(`[data-artifact-detail-missing="${missingId}"]`)?.textContent).toContain(
        "This artifact no longer exists.",
      ),
    );
    expect(requests.some((r) => r.method === "GET" && r.path === `/api/artifacts/${missingId}`)).toBe(true);
  });

  test("server-side search finds artifacts beyond the first 200 and opens them", async () => {
    const many = Array.from({ length: 201 }, (_, i) =>
      artifact(`art-${i}`, {
        title: i === 200 ? "Needle report" : `Routine item ${i}`,
        created_at: Date.now() - i * 1000,
      }),
    );
    const target = many[200]!;
    mount({ hash: "#/artifacts", artifacts: many });
    await vi.waitFor(() => expect(ids()).toHaveLength(200));

    typeInto($("[data-artifact-search]") as HTMLInputElement, "needle");
    await vi.waitFor(() => expect(ids()).toEqual([target.id]));
    expect(
      requests.some(
        (r) => r.method === "GET" && r.path === "/api/artifacts" && r.query.get("q") === "needle",
      ),
    ).toBe(true);

    tap($(`[data-artifact-id="${target.id}"]`)!);
    const pane = await find(`[data-artifact-viewer="${target.id}"]`);
    expect($("iframe", pane)?.getAttribute("src")).toBe(`http://daemon.test/artifacts/${target.id}/embed`);
    expect(requests.some((r) => r.method === "GET" && r.path === `/api/artifacts/${target.id}`)).toBe(true);
  });

  test("project filter covers archived sessions, project rooms and room members", async () => {
    const archivedSession = session("s-arch", {
      title: "Archived session",
      project_id: "p2",
      archived_at: 1_700_000_000_000,
    });
    const memberSession = session("s-member", { title: "Room member", project_id: null });
    const roomProject = room("r-legacy", {
      title: "Legacy room",
      project_id: "p3",
      members: [{ session_id: "s-member" }] as unknown as RoomSummary["members"],
    });
    const artifacts = [
      artifact(HEX_A, {
        title: "Archived session report",
        session_id: "s-arch",
        session_title: "Archived session",
      }),
      artifact(HEX_M, {
        title: "Room artifact",
        room_id: "r-legacy",
        room_title: "Legacy room",
      }),
      artifact(HEX_I, { title: "Member artifact", session_id: "s-member" }),
      artifact(HEX_V, { title: "Other artifact" }),
    ];
    mount({
      hash: "#/artifacts",
      artifacts,
      sessions: [archivedSession, memberSession],
      rooms: [roomProject],
      projects: [
        projectSummary("p2", { title: "Archived project", status: "completed" }),
        projectSummary("p3", { title: "Room project" }),
      ],
    });
    await vi.waitFor(() => expect(ids()).toHaveLength(4));

    const contextFilter = $("[data-artifact-context-filter]") as HTMLSelectElement;
    // The archived project is offered from /api/projects even though its session is not in state.sessions.
    expect(
      [...contextFilter.options].some((o) => o.value === "project:p2" && o.textContent === "Archived project"),
    ).toBe(true);

    choose(contextFilter, "project:p2");
    await vi.waitFor(() => expect(ids()).toEqual([HEX_A]));
    expect(
      requests.some(
        (r) => r.method === "GET" && r.path === "/api/artifacts" && r.query.get("project_id") === "p2",
      ),
    ).toBe(true);

    choose(contextFilter, "project:p3");
    await vi.waitFor(() => expect(ids()).toEqual([HEX_M, HEX_I]));
    expect(
      requests.some(
        (r) => r.method === "GET" && r.path === "/api/artifacts" && r.query.get("project_id") === "p3",
      ),
    ).toBe(true);
  });

  test("renders an image with click-to-open fullscreen", async () => {
    mount({ hash: `#/artifacts/${HEX_I}` });
    const pane = await find(`[data-artifact-viewer="${HEX_I}"]`);
    const preview = await find(`[data-artifact-image="${HEX_I}"]`, pane);
    const img = $("img", preview) as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.getAttribute("src")).toBe(`http://daemon.test/artifacts/${HEX_I}`);
    tap(preview);
    await find(`[data-artifact-image-fullscreen="${HEX_I}"]`);
  });

  test("renders a video with controls, playsinline and preload metadata", async () => {
    mount({ hash: `#/artifacts/${HEX_V}` });
    const pane = await find(`[data-artifact-viewer="${HEX_V}"]`);
    const video = await find(`[data-artifact-video="${HEX_V}"]`, pane);
    expect(video.tagName).toBe("VIDEO");
    expect(video.hasAttribute("controls")).toBe(true);
    expect(video.hasAttribute("playsinline")).toBe(true);
    expect(video.getAttribute("preload")).toBe("metadata");
    expect(video.getAttribute("src")).toBe(`http://daemon.test/artifacts/${HEX_V}`);
  });

  test("renders a file metadata card and download buttons", async () => {
    mount({ hash: `#/artifacts/${HEX_F}` });
    const pane = await find(`[data-artifact-viewer="${HEX_F}"]`);
    const card = await find(`[data-artifact-file="${HEX_F}"]`, pane);
    expect(card.textContent).toContain("bundle.zip");
    expect(card.textContent).toContain("application/zip");
    expect(card.textContent).toContain("512 B");
    expect(card.textContent).toContain("Bundle archive");
    expect($('[data-artifact-action="download-file"]', card)?.getAttribute("href")).toBe(
      `http://daemon.test/artifacts/${HEX_F}/download`,
    );
    expect($('[data-artifact-action="download"]', pane)?.getAttribute("href")).toBe(
      `http://daemon.test/artifacts/${HEX_F}/download`,
    );
  });

  test("deletes an artifact only after confirmation", async () => {
    mount({ hash: `#/artifacts/${HEX_F}` });
    const pane = await find(`[data-artifact-viewer="${HEX_F}"]`);

    tap(button("Delete", pane));
    const confirm = await find(`[data-delete-artifact="${HEX_F}"]`);
    expect(deletes()).toHaveLength(0);

    tap(button("Cancel", confirm));
    await vi.waitFor(() => expect($(`[data-delete-artifact="${HEX_F}"]`)).toBeNull());
    expect(deletes()).toHaveLength(0);

    tap(button("Delete", pane));
    const confirmAgain = await find(`[data-delete-artifact="${HEX_F}"]`);
    tap(button("Delete artifact", confirmAgain));
    await vi.waitFor(() => expect(deletes()).toHaveLength(1));
    expect(deletes()[0]!.path).toBe(`/api/artifacts/${HEX_F}`);
    await vi.waitFor(() => expect(viewer(HEX_F)).toBeNull());
    expect(location.hash).toBe("#/artifacts");
    await vi.waitFor(() => expect(ids()).not.toContain(HEX_F));
  });

  test("context chips navigate to the origin session and room", async () => {
    mount({ hash: `#/artifacts/${HEX_A}` });
    const pane = await find(`[data-artifact-viewer="${HEX_A}"]`);
    tap($(`[data-artifact-session="s1"]`, pane)!);
    expect(location.hash).toBe("#/session/s1");

    history.replaceState(null, "", `#/artifacts/${HEX_A}`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    const roomChip = await find(`[data-artifact-room="r1"]`);
    tap(roomChip);
    expect(location.hash).toBe("#/room/r1");
  });
});

function url(method: string, path: string): boolean {
  return requests.some((r) => r.method === method && r.path === path);
}
