import { afterEach, beforeEach, expect, vi } from "vitest";
import { render } from "@solidjs/web";
import { createComponent, flush } from "solid-js";
import { LeashProviders, LeashShell } from "../src/app/LeashApp";
import { createDaemonConnection } from "../src/daemon/connection";
import type {
  AgentModelCatalog,
  DaemonStatus,
  HumanCommentRow,
  MyPr,
  PrEventRow,
  PrListEntry,
  ProjectDetail,
  ProjectSummary,
  RepoEntry,
  RepoView,
  RoomDetail,
  RoomSummary,
  RoutineItemRow,
  RoutineListEntry,
  RoutineRunRow,
  SessionSummary,
  TimelineItem,
  WorktreeEntry,
} from "../src/daemon/generated/protocol";
import { PROTOCOL_VERSION } from "../src/daemon/generated/protocol";
import type { FeatureSlots } from "../src/features/context";
import { HeaderBreadcrumb } from "../src/features/HeaderBreadcrumb";
import { LeashFeatures } from "../src/features/LeashFeatures";
import { projectsShellView } from "../src/features/projects/view";
import { prsShellView } from "../src/features/prs/view";
import { reposShellView } from "../src/features/repos/view";
import { routinesShellView } from "../src/features/routines/view";
import { sessionsShellView } from "../src/features/sessions/SessionsView";
import type { Platform } from "../src/platform";
import { FakeWebSocket, fakeDaemonFetch, fakePlatform, fakeStatus } from "./fake-daemon";

// The browser suites run once per viewport instance in vitest.config.ts.
export const wide = () => window.innerWidth >= 1024;

export interface WorkRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
}

/** What the fake daemon serves. The lists are read on every request, so tests can change them. */
export interface WorkData {
  sessions?: SessionSummary[];
  /** Archived sessions only served by `GET /api/sessions/{id}`, never listed in `/api/sessions`. */
  archivedSessions?: SessionSummary[];
  timelines?: Record<string, TimelineItem[]>;
  rooms?: RoomSummary[];
  roomDetails?: Record<string, RoomDetail>;
  prs?: PrListEntry[];
  projects?: ProjectSummary[];
  projectDetails?: Record<string, ProjectDetail>;
  routines?: RoutineListEntry[];
  repoView?: RepoView;
  myPrs?: MyPr[];
  comments?: Record<string, HumanCommentRow[]>;
  history?: Record<string, PrEventRow[]>;
  status?: Partial<DaemonStatus>;
  config?: unknown;
  catalogs?: AgentModelCatalog[];
  /** Answers a request before the defaults; `undefined` falls through to them. A promise delays the answer. */
  handle?: (req: WorkRequest) => unknown;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** fakeDaemonFetch plus the work endpoints, recording each request with its query. */
export function workFetch(data: WorkData, requests: WorkRequest[]): typeof fetch {
  const base = fakeDaemonFetch({ sessions: data.sessions, catalogs: data.catalogs });
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://daemon.test");
    const query = Object.fromEntries(url.searchParams);
    delete query.token;
    const req: WorkRequest = {
      method: init?.method ?? "GET",
      path: url.pathname,
      query,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    requests.push(req);
    const custom = await data.handle?.(req);
    if (custom !== undefined) return custom instanceof Response ? custom : json(custom);
    if (req.method === "GET") {
      const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(req.path);
      if (sessionMatch) {
        const id = decodeURIComponent(sessionMatch[1]!);
        const found =
          data.sessions?.find((s) => s.id === id) ?? data.archivedSessions?.find((s) => s.id === id);
        if (found) {
          return json({
            session: found,
            timeline: data.timelines?.[id] ?? [],
            approvals: [],
            elicitations: [],
            queued_prompts: [],
            todos: null,
            artifacts: [],
          });
        }
      }
      const roomMatch = /^\/api\/rooms\/([^/]+)$/.exec(req.path);
      if (roomMatch) {
        const id = decodeURIComponent(roomMatch[1]!);
        const detail =
          data.roomDetails?.[id] ??
          (() => {
            const found = data.rooms?.find((r) => r.id === id);
            return found ? { room: found, messages: [], approvals: [], elicitations: [], artifacts: [] } : null;
          })();
        return detail ? json(detail) : json({ error: `room not found: ${id}` }, 404);
      }
      const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(req.path);
      if (projectMatch) {
        const id = decodeURIComponent(projectMatch[1]!);
        const detail =
          data.projectDetails?.[id] ??
          (() => {
            const summary = data.projects?.find((p) => p.id === id);
            return summary ? { project: summary, sessions: [], rooms: [], prs: [], repos: [], attention: [] } : null;
          })();
        return detail ? json(detail) : json({ error: "project not found" }, 404);
      }
      const detachPreview = /^\/api\/projects\/([^/]+)\/detach-preview$/.exec(req.path);
      if (detachPreview) {
        return json({ can_detach: true, reason: null, affected_prs: [] });
      }
      switch (req.path) {
        case "/api/status":
          return json({ ...fakeStatus(PROTOCOL_VERSION), ...data.status });
        case "/api/rooms":
          return json(data.rooms ?? []);
        case "/api/prs":
          return json(data.prs ?? []);
        case "/api/projects":
          return json(data.projects ?? []);
        case "/api/prs/my":
          return json(data.myPrs ?? []);
        case "/api/pr-comments":
          return json(data.comments?.[query.pr ?? ""] ?? []);
        case "/api/pr-history":
          return json(data.history?.[query.pr ?? ""] ?? []);
        case "/api/routines":
          return json(data.routines ?? []);
        case "/api/repos":
          return json(data.repoView ?? { roots: [], repos: [] });
        case "/api/config":
          return json(data.config ?? {});
      }
    }
    if (req.path === "/api/prs/resume" && req.method === "POST") {
      const body = req.body as { pr_id?: string; session_id?: string | null };
      const pr = data.prs?.find((p) => p.id === body.pr_id);
      if (pr) {
        pr.watch_paused = false;
        pr.pr_lifecycle = "open";
        return json({ ok: true, pr_id: pr.id, session_id: pr.session_id, pr });
      }
      return json({ error: "PR not found" }, 404);
    }
    if (req.path === "/api/prs" && req.method === "DELETE") {
      const pr = data.prs?.find((p) => p.id === query.pr);
      if (pr) {
        pr.watch_paused = true;
        return json({ ok: true, paused: true, pr_id: pr.id });
      }
      return json({ ok: true, paused: false, pr_id: query.pr });
    }
    const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(req.path);
    if (projectMatch && req.method === "PATCH") {
      const id = decodeURIComponent(projectMatch[1]!);
      const body = (req.body ?? {}) as Partial<ProjectSummary>;
      const detail = data.projectDetails?.[id];
      const summary = data.projects?.find((p) => p.id === id);
      if (summary) Object.assign(summary, body, { updated_at: Date.now() });
      if (detail) Object.assign(detail.project, body, { updated_at: Date.now() });
      if (detail) return json(detail);
      if (summary) return json({ project: summary, sessions: [], rooms: [], prs: [], repos: [], attention: [] });
      return json({ error: "project not found" }, 404);
    }
    if (req.path === "/api/projects" && req.method === "POST") {
      const body = (req.body ?? {}) as { title?: string; description?: string | null };
      const id = `project-${(data.projects?.length ?? 0) + 1}`;
      const now = Date.now();
      const summary = {
        id,
        title: body.title?.trim() || "Untitled project",
        description: body.description ?? "",
        status: "open",
        session_count: 0,
        active_session_count: 0,
        pr_open_count: 0,
        pr_merged_count: 0,
        pr_closed_count: 0,
        repo_count: 0,
        attention_count: 0,
        artifact_count: 0,
        created_at: now,
        updated_at: now,
      } as ProjectSummary;
      const detail = { project: summary, sessions: [], rooms: [], prs: [], repos: [], attention: [], artifacts: [] } as ProjectDetail;
      data.projects = [...(data.projects ?? []), summary];
      data.projectDetails = { ...(data.projectDetails ?? {}), [id]: detail };
      return json(detail, 201);
    }
    const attachMatch = /^\/api\/projects\/([^/]+)\/(attach|detach)$/.exec(req.path);
    if (attachMatch && req.method === "POST") {
      const id = decodeURIComponent(attachMatch[1]!);
      const detail = data.projectDetails?.[id];
      if (!detail) return json({ error: "project not found" }, 404);
      if (attachMatch[2] === "attach" && (req.body as { reopen_project?: boolean })?.reopen_project) {
        detail.project.status = "open";
      }
      return json(detail);
    }
    return base(input, init);
  }) as typeof fetch;
}

const slots: FeatureSlots = {
  renderDiff: () => null,
  renderTerminal: () => null,
};

function WorkShell() {
  const views = [sessionsShellView(), projectsShellView(), prsShellView(), routinesShellView(), reposShellView()];
  const headerLeft = wide() ? createComponent(HeaderBreadcrumb, { views }) : undefined;
  return createComponent(LeashShell, { views, headerLeft });
}

export interface WorkHarness {
  requests: WorkRequest[];
  copied: string[];
  opened: string[];
  /** Requests with this method and path. */
  sent(method: string, path: string): WorkRequest[];
  /** Mounts the shell with the sessions and work views; `hash` is the URL it opens with. */
  mount(data?: WorkData, options?: { hash?: string; platform?: Partial<Platform>; slots?: Partial<FeatureSlots> }): void;
}

/** Registers the per-test setup and teardown; call it once at the top of a suite. */
export function useWorkHarness(): WorkHarness {
  let container: HTMLDivElement;
  let dispose: (() => void) | undefined;
  const harness: WorkHarness = {
    requests: [],
    copied: [],
    opened: [],
    sent: (method, path) => harness.requests.filter((r) => r.method === method && r.path === path),
    mount(data = {}, options = {}) {
      if (options.hash) history.replaceState(null, "", options.hash);
      const platform = fakePlatform({
        copyText: async (text) => void harness.copied.push(text),
        openExternal: async (url) => void harness.opened.push(url),
        ...options.platform,
      });
      const connection = createDaemonConnection({ ...platform, fetch: workFetch(data, harness.requests) });
      const mergedSlots: FeatureSlots = { ...slots, ...options.slots };
      dispose = render(
        () =>
          createComponent(LeashProviders, {
            platform,
            connection,
            get children() {
              return createComponent(LeashFeatures, {
                slots: mergedSlots,
                get children() {
                  return createComponent(WorkShell, {});
                },
              });
            },
          }),
        container,
      );
    },
  };

  beforeEach(() => {
    harness.requests = [];
    harness.copied = [];
    harness.opened = [];
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
    container = document.createElement("div");
    container.style.height = "100vh";
    document.body.appendChild(container);
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    container.remove();
    vi.unstubAllGlobals();
    history.replaceState(null, "", location.pathname + location.search);
  });

  return harness;
}

export const $ = (selector: string, root: ParentNode = document) => root.querySelector<HTMLElement>(selector);
export const $$ = (selector: string, root: ParentNode = document) => [...root.querySelectorAll<HTMLElement>(selector)];

export function buttons(label: string | RegExp, root: ParentNode = document): HTMLButtonElement[] {
  return [...root.querySelectorAll<HTMLButtonElement>("button")].filter((b) => {
    const text = (b.textContent ?? "").trim();
    return typeof label === "string" ? text === label : label.test(text);
  });
}

export function button(label: string | RegExp, root: ParentNode = document): HTMLButtonElement {
  const found = buttons(label, root);
  if (found.length === 0) throw new Error(`no button "${label}"`);
  return found[0]!;
}

// Signal writes commit on the next flush; a user's next keystroke or tap always comes after it.
export function typeInto(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  el.value = value;
  el.dispatchEvent(new InputEvent("input", { bubbles: true }));
  flush();
}

export function tap(el: HTMLElement) {
  el.click();
  flush();
}

export function choose(el: HTMLSelectElement, value: string) {
  el.value = value;
  el.dispatchEvent(new Event("change", { bubbles: true }));
  flush();
}

export function toggle(el: HTMLInputElement) {
  el.click();
  flush();
}

export async function find(selector: string, root?: ParentNode): Promise<HTMLElement> {
  return vi.waitFor(() => {
    const el = $(selector, root);
    expect(el, selector).not.toBeNull();
    return el!;
  });
}

/** The detail pane: beside the list (wide) or pushed over it (narrow). */
export function detail(): HTMLElement | null {
  return $("[data-split-detail]");
}

/** Asserts the layout for the viewport: side by side on wide screens, pushed on narrow ones. */
export function expectLayout(listSelector: string) {
  if (wide()) {
    expect($('[data-split="side-by-side"]')).not.toBeNull();
    expect($(listSelector)?.closest("[aria-hidden]")).toBeNull();
  } else {
    expect($('[data-split="stacked"]')).not.toBeNull();
    expect($(listSelector)?.closest('[aria-hidden="true"]')).not.toBeNull();
    expect($('[data-nav="tabs"]')?.hidden).toBe(true);
  }
}

// Fixtures: only the fields the views read; the casts keep them short.

export function prEntry(id: string, extra: Partial<PrListEntry> = {}): PrListEntry {
  return {
    id,
    url: `https://${id.replace("#", "/pull/")}`,
    agent: "claude",
    session_id: "s1",
    cwd: "/work/api",
    registered_at: 0,
    last_checked_at: Date.now() - 60_000,
    last_status: "ok",
    title: `Title of ${id}`,
    human_open: 0,
    session_paused: false,
    eval_cost_usd: 0,
    eval_count: 0,
    ...extra,
  } as PrListEntry;
}

export function humanComment(prId: string, itemId: string, extra: Partial<HumanCommentRow> = {}): HumanCommentRow {
  return {
    pr_id: prId,
    item_id: itemId,
    kind: "review_comment",
    author: "alice",
    body: `body of ${itemId}`,
    first_seen_at: Date.now() - 120_000,
    gh_resolved: false,
    ...extra,
  } as HumanCommentRow;
}

export function prEvent(prId: string, id: number, kind: string, detail: unknown = null): PrEventRow {
  return { id, pr_id: prId, ts: Date.now() - id * 1000, kind, detail } as PrEventRow;
}

export function myPr(owner: string, repo: string, number: number, extra: Partial<MyPr> = {}): MyPr {
  return {
    id: `github.com/${owner}/${repo}#${number}`,
    host: "github.com",
    owner,
    repo,
    number,
    title: `${repo} change ${number}`,
    url: `https://github.com/${owner}/${repo}/pull/${number}`,
    is_draft: false,
    updated_at: "",
    watched: false,
    ...extra,
  };
}

export function routineItemRow(
  routineId: string,
  itemKey: string,
  extra: Partial<RoutineItemRow> = {},
): RoutineItemRow {
  return {
    routine_id: routineId,
    item_key: itemKey,
    title: `Summary of ${itemKey}`,
    url: `https://tracker.test/browse/${itemKey}`,
    status: "in_progress",
    reason: null,
    session_id: "s1",
    pr_id: null,
    cwd: "/work/api",
    metadata: null,
    created_at: Date.now() - 3_600_000,
    updated_at: Date.now() - 1_800_000,
    dismissed: false,
    ...extra,
  };
}

export function routineRun(routineId: string, id: number, extra: Partial<RoutineRunRow> = {}): RoutineRunRow {
  return {
    id,
    routine_id: routineId,
    slot: id,
    manual: false,
    trigger: extra.manual ? "manual" : "cron",
    session_id: null,
    session_ids: [],
    started_at: Date.now() - id * 60_000,
    status: "done",
    reason: null,
    logs: [],
    ...extra,
  };
}

export function routineEntry(id: string, extra: Partial<RoutineListEntry> = {}): RoutineListEntry {
  return {
    id,
    dir: `/home/me/.config/leash/routines/${id}`,
    name: `Routine ${id}`,
    description: `What ${id} does`,
    kind: "markdown",
    schedule: "0 9 * * 1-5",
    interval_sec: null,
    timeout_sec: null,
    cwd: "/work",
    enabled: true,
    valid: true,
    error: null,
    status: "idle",
    reason: null,
    session_id: null,
    last_run_at: null,
    next_run_at: null,
    events: [],
    emits: [],
    items: [],
    recent_runs: [],
    ...extra,
  };
}

export function worktree(path: string, extra: Partial<WorktreeEntry> = {}): WorktreeEntry {
  return { path, branch: "main", head: "abcdef1234", main: false, locked: false, prunable: false, prs: [], items: [], ...extra };
}

export function repoEntry(path: string, worktrees: WorktreeEntry[], extra: Partial<RepoEntry> = {}): RepoEntry {
  return { path, root: "/work", worktrees, ...extra } as RepoEntry;
}
