import { createDaemonConnection } from "../src/daemon/connection";
import { PROTOCOL_VERSION } from "../src/daemon/generated/protocol";
import type {
  AgentModelCatalog,
  DaemonEvent,
  DaemonStatus,
  PendingApproval,
  PendingElicitation,
  PrListEntry,
  ProjectDetail,
  ProjectSummary,
  SessionSummary,
  SessionTodos,
  TimelineItem,
} from "../src/daemon/generated/protocol";
import type { Platform } from "../src/platform";

/** A WebSocket the tests drive by hand; `install()` swaps it in for the global one. */
export class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  emit(event: DaemonEvent): void {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(event) }));
  }

  /** What the UI sent, parsed. */
  sent: unknown[] = [];

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }

  /** The daemon went away. */
  drop(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.(new CloseEvent("close"));
  }

  static latest(): FakeWebSocket | undefined {
    return FakeWebSocket.instances.at(-1);
  }
}

export interface FakeDaemonOptions {
  protocolVersion?: number | null;
  /** Requests without this token get 401. */
  requireToken?: string;
  sessions?: SessionSummary[];
  approvals?: PendingApproval[];
  elicitations?: PendingElicitation[];
  /** Watched PRs returned by `/api/prs` and `/api/prs/resume`. */
  prs?: PrListEntry[];
  /** Projects returned by `/api/projects`; POST/PATCH mutate this list when it is an array. */
  projects?: ProjectSummary[];
  /** Details returned by `/api/projects/{id}`. */
  projectDetails?: Record<string, ProjectDetail>;
  /** Task list returned with every session detail. */
  todos?: SessionTodos | null;
  /** Timeline returned with every session detail. */
  timeline?: TimelineItem[];
  /** `/api/agents/catalog`; empty by default. */
  catalogs?: AgentModelCatalog[];
  /** Every request, with its parsed JSON body. */
  requests?: FakeRequest[];
  /** Answers a request before the defaults; `undefined` falls through to them. */
  handle?: (req: FakeRequest) => unknown;
}

export interface FakeRequest {
  method: string;
  path: string;
  /** Parsed query string, for routes that take options (`?path=…`, `?pr=…`). */
  query: URLSearchParams;
  body: unknown;
}

export function fakeStatus(protocolVersion: number | null): DaemonStatus {
  return {
    pid: 4242,
    version: "test",
    protocol_version: protocolVersion,
    leash_home: "/home/dev/.config/leash",
    home: "/home/dev",
    available_agents: [],
  } as unknown as DaemonStatus;
}

/** Answers the daemon's list endpoints with empty data; `/api/status` per the options. */
export function fakeDaemonFetch(options: FakeDaemonOptions = {}): typeof fetch {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const projects = options.projects ?? [];
  const projectDetails = options.projectDetails ?? {};

  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://daemon.test");
    if (options.requireToken) {
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      if (auth !== `Bearer ${options.requireToken}`) return json(401, { error: "unauthorized" });
    }
    const req: FakeRequest = {
      method: init?.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    options.requests?.push(req);
    const custom = options.handle?.(req);
    if (custom !== undefined) return custom instanceof Response ? custom : json(200, custom);
    const detail = req.method === "GET" ? /^\/api\/sessions\/([^/]+)$/.exec(url.pathname) : null;
    if (detail) {
      const id = decodeURIComponent(detail[1]!);
      const session = options.sessions?.find((s) => s.id === id);
      if (!session) return json(404, { error: `session not found: ${id}` });
      return json(200, {
        session,
        timeline: options.timeline ?? [],
        approvals: options.approvals?.filter((a) => a.session_id === id) ?? [],
        elicitations: options.elicitations?.filter((e) => e.session_id === id) ?? [],
        queued_prompts: [],
        todos: options.todos ?? null,
      });
    }
    const projectPath = /^\/api\/projects\/([^/]+)$/.exec(url.pathname);
    const projectAction = /^\/api\/projects\/([^/]+)\/(attach|detach-preview|detach)$/.exec(url.pathname);
    if (req.method === "GET" && url.pathname === "/api/projects") {
      const status = url.searchParams.get("status");
      return json(200, status ? projects.filter((p) => p.status === status) : [...projects]);
    }
    if (req.method === "POST" && url.pathname === "/api/projects") {
      const body = (req.body ?? {}) as {
        title?: string;
        description?: string | null;
        from_session_id?: string | null;
        from_room_id?: string | null;
      };
      const now = Date.now();
      const id = `project-${projects.length + 1}`;
      const summary: ProjectSummary = {
        id,
        title: body.title?.trim() || "Untitled project",
        description: body.description ?? "",
        status: "open",
        session_count: body.from_session_id || body.from_room_id ? 1 : 0,
        active_session_count: body.from_session_id || body.from_room_id ? 1 : 0,
        pr_open_count: 0,
        pr_merged_count: 0,
        pr_closed_count: 0,
        repo_count: 0,
        attention_count: 0,
        created_at: now,
        updated_at: now,
      };
      const detail: ProjectDetail = {
        project: summary,
        sessions: [],
        rooms: [],
        prs: [],
        repos: [],
        attention: [],
      };
      projects.push(summary);
      projectDetails[id] = detail;
      return json(201, detail);
    }
    if (projectPath && req.method === "GET") {
      const id = decodeURIComponent(projectPath[1]!);
      const detail =
        projectDetails[id] ??
        (() => {
          const summary = projects.find((p) => p.id === id);
          return summary ? { project: summary, sessions: [], rooms: [], prs: [], repos: [], attention: [] } : null;
        })();
      return detail ? json(200, detail) : json(404, { error: "project not found" });
    }
    if (projectPath && req.method === "PATCH") {
      const id = decodeURIComponent(projectPath[1]!);
      const summary = projects.find((p) => p.id === id);
      const detail = projectDetails[id];
      if (!summary && !detail) return json(404, { error: "project not found" });
      const body = (req.body ?? {}) as Partial<ProjectSummary>;
      if (summary) Object.assign(summary, body, { updated_at: Date.now() });
      if (detail) {
        const target = detail.project;
        Object.assign(target, body, { updated_at: Date.now() });
        if (!summary) return json(200, detail);
        // Keep a mutable detail pointing at the same summary object when it exists.
      }
      const target = detail ?? { project: summary!, sessions: [], rooms: [], prs: [], repos: [], attention: [] };
      if (detail) projectDetails[id] = { ...detail, project: summary ?? detail.project };
      return json(200, detail ? { ...detail, project: summary ?? detail.project } : target);
    }
    if (projectAction) {
      const id = decodeURIComponent(projectAction[1]!);
      const action = projectAction[2];
      const detail = projectDetails[id];
      if (!detail) return json(404, { error: "project not found" });
      const syncCounts = () => {
        detail.project.session_count = detail.sessions.length + detail.rooms.length;
        detail.project.active_session_count =
          detail.sessions.filter((s) => s.archived_at == null).length +
          detail.rooms.filter((r) => r.archived_at == null).length;
        detail.project.pr_open_count = detail.prs.filter((p) => (p.pr.pr_lifecycle ?? "open") === "open").length;
        detail.project.pr_merged_count = detail.prs.filter((p) => p.pr.pr_lifecycle === "merged").length;
        detail.project.pr_closed_count = detail.prs.filter((p) => p.pr.pr_lifecycle === "closed").length;
        detail.project.repo_count = detail.repos.length;
        detail.project.attention_count = detail.attention.length;
      };
      if (action === "detach-preview") {
        const sessionId = url.searchParams.get("session_id");
        const roomId = url.searchParams.get("room_id");
        const affected = detail.prs
          .filter((node) => (sessionId ? node.session_ids.includes(sessionId) : roomId ? node.repo_key.startsWith("github.com/") : false))
          .map((node) => node.pr);
        return json(200, { can_detach: true, reason: null, affected_prs: affected });
      }
      if (action === "attach") {
        const body = (req.body ?? {}) as { session_id?: string; room_id?: string; reopen_project?: boolean };
        if (body.reopen_project) detail.project.status = "open";
        if (body.session_id && !detail.sessions.some((s) => s.session_id === body.session_id)) {
          const session = options.sessions?.find((s) => s.id === body.session_id);
          detail.sessions.push({
            session_id: body.session_id,
            agent: session?.agent ?? "claude",
            title: session?.title ?? body.session_id,
            cwd: session?.cwd ?? "/tmp",
            worktree_path: session?.worktree_path ?? null,
            worktree_branch: session?.worktree_branch ?? null,
            status: session?.status ?? "idle",
            project_origin: "attached",
            archived_at: null,
            repo_keys: [],
            created_at: session?.created_at_ms ?? Date.now(),
            updated_at: session?.updated_at_ms ?? Date.now(),
          });
        }
        if (body.room_id && !detail.rooms.some((r) => r.room_id === body.room_id)) {
          detail.rooms.push({
            room_id: body.room_id,
            name: body.room_id,
            cwd: "/tmp",
            member_count: 0,
            project_origin: "attached",
            archived_at: null,
            repo_keys: [],
            created_at: Date.now(),
            updated_at: Date.now(),
          });
        }
        syncCounts();
        return json(200, detail);
      }
      const body = (req.body ?? {}) as { session_id?: string; room_id?: string };
      if (body.session_id) detail.sessions = detail.sessions.filter((s) => s.session_id !== body.session_id);
      if (body.room_id) detail.rooms = detail.rooms.filter((r) => r.room_id !== body.room_id);
      syncCounts();
      return json(200, detail);
    }
    if (req.method === "POST" && url.pathname === "/api/prs/resume") {
      const body = (req.body ?? {}) as { pr_id?: string; session_id?: string | null };
      const list = options.prs ?? [];
      const found = list.find((p) => p.id === body.pr_id);
      if (!found) return json(404, { error: `PR not found: ${body.pr_id}` });
      found.watch_paused = false;
      found.pr_lifecycle = "open";
      return json(200, { ok: true, pr_id: found.id, session_id: found.session_id, pr: found });
    }
    switch (url.pathname) {
      case "/api/status":
        return json(200, fakeStatus(options.protocolVersion === undefined ? PROTOCOL_VERSION : options.protocolVersion));
      case "/api/sessions":
        return json(200, options.sessions ?? []);
      case "/api/approvals":
        return json(200, options.approvals ?? []);
      case "/api/elicitations":
        return json(200, options.elicitations ?? []);
      case "/api/prs":
        return json(200, options.prs ?? []);
      case "/api/repos":
        return json(200, { repos: [], worktrees: [] });
      case "/api/agents/catalog":
        return json(200, options.catalogs ?? []);
      default:
        return json(200, []);
    }
  }) as typeof fetch;
}

/**
 * Daemons by origin, for restarts: `up` (re)starts one with new options, `down` makes requests
 * to it fail like fetch does when nothing listens.
 */
export function fakeNetwork() {
  const daemons = new Map<string, typeof fetch>();
  const fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const daemon = daemons.get(new URL(String(input), "http://daemon.test").origin);
    return daemon ? daemon(input, init) : Promise.reject(new TypeError("Failed to fetch"));
  }) as typeof globalThis.fetch;
  return {
    fetch,
    up: (origin: string, options: FakeDaemonOptions = {}) => void daemons.set(origin, fakeDaemonFetch(options)),
    down: (origin: string) => void daemons.delete(origin),
  };
}

export function fakePlatform(overrides: Partial<Platform> = {}): Platform & { tokens: Array<string | null> } {
  const tokens: Array<string | null> = [];
  let token: string | null = null;
  return {
    kind: "pwa",
    basePath: "",
    localDaemon: async () => ({ baseUrl: "http://daemon.test", token }),
    setToken: (t) => {
      tokens.push(t);
      token = t;
    },
    openExternal: async () => {},
    copyText: async () => {},
    tokens,
    ...overrides,
  };
}

export function fakeConnection(platform: Platform, options: FakeDaemonOptions = {}) {
  return createDaemonConnection({ ...platform, fetch: fakeDaemonFetch(options) });
}
