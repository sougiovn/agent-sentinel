import { createDaemonConnection } from "../src/daemon/connection";
import { PROTOCOL_VERSION } from "../src/daemon/generated/protocol";
import { timelineItemCursor } from "../src/lib/timeline";
import type {
  AgentModelCatalog,
  ArtifactKind,
  ArtifactSummary,
  DaemonEvent,
  DaemonStatus,
  PendingApproval,
  PendingElicitation,
  PluginInfo,
  PrListEntry,
  ProjectDetail,
  ProjectSummary,
  RoomSummary,
  SessionSummary,
  SessionTodos,
  TailscaleConnectRequest,
  TailscaleDisconnectRequest,
  TailscaleStatus,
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
  /** Artifacts returned by `/api/artifacts`; DELETE removes them in place when it is an array. */
  artifacts?: ArtifactSummary[];
  /** Rooms returned by `/api/rooms`; also used by the artifact `project_id` filter union. */
  rooms?: RoomSummary[];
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
  /** Initial Tailscale plugin state served by `/api/plugins` and `/api/tailscale`. */
  tailscale?: Partial<TailscaleStatus>;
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
  const html = (body: string) =>
    new Response(body, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
  const text = (status: number, body: string, headers: Record<string, string> = {}) =>
    new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } });
  const escapeHtml = (value: string) =>
    value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const tinyPng = () => {
    try {
      return Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="), (c) => c.charCodeAt(0));
    } catch {
      return new Uint8Array();
    }
  };
  const projects = options.projects ?? [];
  const projectDetails = options.projectDetails ?? {};
  const artifacts = options.artifacts ?? [];
  const findArtifact = (id: string) => artifacts.find((a) => a.id === id);
  const tailscaleState: TailscaleStatus = {
    installed: false,
    install_source: "not_installed",
    binary_path: null,
    version: null,
    enabled: false,
    state: "stopped",
    hostname: "",
    allowed_users: [],
    fqdn: null,
    url: null,
    tailnet_name: null,
    owner_login: null,
    auth_url: null,
    error: null,
    pwa_ready: true,
    ...options.tailscale,
  };

  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://daemon.test");
    if (options.requireToken && !url.pathname.startsWith("/artifacts/")) {
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      if (auth !== `Bearer ${options.requireToken}`) return json(401, { error: "unauthorized" });
    }
    let parsedBody: unknown;
    if (typeof init?.body === "string") {
      try {
        parsedBody = JSON.parse(init.body);
      } catch {
        parsedBody = init.body;
      }
    }
    const req: FakeRequest = {
      method: init?.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      body: parsedBody,
    };
    options.requests?.push(req);
    const custom = options.handle?.(req);
    if (custom !== undefined) return custom instanceof Response ? custom : json(200, custom);

    // Artifacts: authenticated management API
    if (req.method === "GET" && url.pathname === "/api/artifacts") {
      const kind = url.searchParams.get("kind")?.trim() || url.searchParams.get("format")?.trim();
      const agent = url.searchParams.get("agent")?.trim();
      const sessionId = url.searchParams.get("session_id")?.trim();
      const roomId = url.searchParams.get("room_id")?.trim();
      const projectId = url.searchParams.get("project_id")?.trim();
      const q = url.searchParams.get("q")?.trim().toLowerCase();
      // Mirror the daemon's project union: direct link, project sessions (archived included),
      // project rooms, and members of project rooms.
      const sessions = options.sessions ?? [];
      const rooms = options.rooms ?? [];
      const sessionProjects = new Map<string, string>();
      for (const s of sessions) if (s.project_id) sessionProjects.set(s.id, s.project_id);
      const roomProjects = new Map<string, string>();
      const memberProjects = new Map<string, string[]>();
      for (const r of rooms) {
        if (!r.project_id) continue;
        roomProjects.set(r.id, r.project_id);
        for (const m of r.members) {
          const list = memberProjects.get(m.session_id);
          if (list) list.push(r.project_id);
          else memberProjects.set(m.session_id, [r.project_id]);
        }
      }
      const inProject = (a: ArtifactSummary, id: string) =>
        a.project_id === id ||
        (Boolean(a.session_id) &&
          (sessionProjects.get(a.session_id!) === id ||
            (memberProjects.get(a.session_id!) ?? []).includes(id))) ||
        (Boolean(a.room_id) && roomProjects.get(a.room_id!) === id);
      const filtered = artifacts.filter((a) => {
        if (kind && a.kind !== kind) return false;
        if (agent && a.agent !== agent) return false;
        if (sessionId && a.session_id !== sessionId) return false;
        if (roomId && a.room_id !== roomId) return false;
        if (projectId && !inProject(a, projectId)) return false;
        if (q) {
          const hay = [
            a.title,
            a.agent,
            a.session_title ?? "",
            a.room_title ?? "",
            a.original_filename ?? "",
            a.id,
          ]
            .join("\n")
            .toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      const totalBytes = filtered.reduce((sum, a) => sum + a.size_bytes, 0);
      const rawLimit = Number(url.searchParams.get("limit"));
      const rawOffset = Number(url.searchParams.get("offset"));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 500) : 200;
      const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
      return json(200, { artifacts: filtered.slice(offset, offset + limit), total_bytes: totalBytes });
    }
    if (req.method === "POST" && url.pathname === "/api/artifacts") {
      const kind = (url.searchParams.get("kind") || url.searchParams.get("format") || "file") as ArtifactKind;
      const id = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
      const title = url.searchParams.get("title")?.trim() || `Artifact ${String(kind)}`;
      const artifact: ArtifactSummary = {
        id,
        title,
        kind,
        mime_type: kind === "html" ? "text/html; charset=utf-8" : "application/octet-stream",
        original_filename: url.searchParams.get("filename"),
        size_bytes: typeof init?.body === "string" ? init.body.length : 0,
        sha256: "0".repeat(64),
        agent: url.searchParams.get("agent") || "claude",
        session_id: url.searchParams.get("session_id"),
        room_id: url.searchParams.get("room_id"),
        project_id: url.searchParams.get("project_id"),
        external_session_id: url.searchParams.get("external_session_id"),
        session_title: null,
        room_title: null,
        created_at: Date.now(),
        url: `/artifacts/${id}`,
      };
      artifacts.unshift(artifact);
      return json(201, { artifact, url: artifact.url });
    }
    const apiArtifactMatch = /^\/api\/artifacts\/([^/]+)(?:\/(content))?$/.exec(url.pathname);
    if (apiArtifactMatch) {
      const id = decodeURIComponent(apiArtifactMatch[1]!);
      const artifact = findArtifact(id);
      if (apiArtifactMatch[2] === "content") {
        if (req.method !== "GET") return json(405, { error: "method not allowed" });
        if (!artifact) return text(404, "artifact not found");
        if (artifact.kind !== "html" && artifact.kind !== "markdown") {
          return json(415, { error: "rendered content is only available for html and markdown artifacts" });
        }
        return html(
          `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(artifact.title)}</title></head><body data-artifact-content="${escapeHtml(artifact.id)}">${escapeHtml(artifact.title)}</body></html>`,
        );
      }
      if (req.method === "GET") {
        if (!artifact) return json(404, { error: "artifact not found" });
        return json(200, { artifact, url: artifact.url });
      }
      if (req.method === "DELETE") {
        const idx = artifacts.findIndex((a) => a.id === id);
        if (idx >= 0) {
          artifacts.splice(idx, 1);
          return json(200, { ok: true, deleted: true, id });
        }
        return json(200, { ok: true, deleted: false, id });
      }
    }
    const capArtifactMatch = /^\/artifacts\/([^/]+)(?:\/(embed|download))?$/.exec(url.pathname);
    if (capArtifactMatch && (req.method === "GET" || req.method === "HEAD")) {
      const id = decodeURIComponent(capArtifactMatch[1]!);
      const action = capArtifactMatch[2];
      const artifact = findArtifact(id);
      if (!artifact) return text(404, "artifact not found");
      if (action === "embed") {
        if (artifact.kind !== "html" && artifact.kind !== "markdown") {
          return json(415, { error: "only html and markdown artifacts can be embedded" });
        }
        const body = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(artifact.title)}</title></head><body data-artifact-embed="${escapeHtml(artifact.id)}">${escapeHtml(artifact.title)}</body></html>`;
        return req.method === "HEAD" ? new Response(null, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } }) : html(body);
      }
      if (action === "download") {
        const filename = artifact.original_filename || artifact.id;
        const body = `artifact ${artifact.id}`;
        return text(200, body, {
          "Content-Disposition": `attachment; filename="${filename.replace(/["\\\r\n]/g, "_")}"`,
        });
      }
      if (artifact.kind === "image") {
        return new Response(tinyPng(), { status: 200, headers: { "Content-Type": artifact.mime_type || "image/png" } });
      }
      if (artifact.kind === "video") {
        return new Response(new Uint8Array(), {
          status: 200,
          headers: { "Content-Type": artifact.mime_type || "video/mp4", "Accept-Ranges": "bytes", "Content-Length": "0" },
        });
      }
      if (artifact.kind === "file") {
        return text(200, `artifact ${artifact.id}`, {
          "Content-Disposition": `attachment; filename="${artifact.original_filename || artifact.id}"`,
        });
      }
      return html(
        `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(artifact.title)}</title></head><body data-artifact-direct="${escapeHtml(artifact.id)}">${escapeHtml(artifact.title)}</body></html>`,
      );
    }

    const detail = req.method === "GET" ? /^\/api\/sessions\/([^/]+)$/.exec(url.pathname) : null;
    if (detail) {
      const id = decodeURIComponent(detail[1]!);
      const session = options.sessions?.find((s) => s.id === id);
      if (!session) return json(404, { error: `session not found: ${id}` });
      const base = {
        session,
        approvals: options.approvals?.filter((a) => a.session_id === id) ?? [],
        elicitations: options.elicitations?.filter((e) => e.session_id === id) ?? [],
        queued_prompts: [],
        todos: options.todos ?? null,
      };
      const timeline = options.timeline ?? [];
      const rawLimit = url.searchParams.get("limit");
      // No limit keeps the legacy full-timeline response without pagination offsets.
      if (rawLimit === null) return json(200, { ...base, timeline });

      const limit = Number(rawLimit);
      if (!Number.isFinite(limit) || limit < 0) return json(400, { error: "invalid timeline limit" });
      if (limit === 0) {
        return json(200, { ...base, timeline: [], timeline_older_offset: null, timeline_newer_offset: null });
      }
      const pageSize = Math.floor(limit);
      const cursors = timeline.map(timelineItemCursor);
      const around = url.searchParams.get("around");
      const before = url.searchParams.get("before");
      const after = url.searchParams.get("after");
      const cursorIndex = (cursor: string): number => {
        const idx = cursors.indexOf(cursor);
        if (idx < 0) throw new Error("invalid cursor");
        return idx;
      };
      let start = 0;
      let end = timeline.length;
      try {
        if (around !== null) {
          const idx = cursorIndex(around);
          const half = Math.floor(pageSize / 2);
          start = Math.max(0, idx - half);
          end = Math.min(timeline.length, start + pageSize);
          // If clamped near the end, slide back so the window still has `pageSize` items when possible.
          if (end - start < pageSize) start = Math.max(0, end - pageSize);
        } else if (before !== null) {
          end = cursorIndex(before);
          start = Math.max(0, end - pageSize);
        } else if (after !== null) {
          start = cursorIndex(after) + 1;
          end = Math.min(timeline.length, start + pageSize);
        } else {
          start = Math.max(0, timeline.length - pageSize);
          end = timeline.length;
        }
      } catch {
        return json(400, { error: "invalid timeline cursor" });
      }
      const window = timeline.slice(start, end);
      const windowCursors = cursors.slice(start, end);
      return json(200, {
        ...base,
        timeline: window,
        timeline_older_offset: start > 0 ? (windowCursors[0] ?? cursors[start] ?? null) : null,
        timeline_newer_offset: end < timeline.length ? (windowCursors[windowCursors.length - 1] ?? null) : null,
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
        artifact_count: 0,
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
        artifacts: [],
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
          return summary ? { project: summary, sessions: [], rooms: [], prs: [], repos: [], attention: [], artifacts: [] } : null;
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
      const target = detail ?? { project: summary!, sessions: [], rooms: [], prs: [], repos: [], attention: [], artifacts: [] };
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
    if (url.pathname === "/api/plugins" && req.method === "GET") {
      const list: PluginInfo[] = [
        {
          id: "tailscale",
          name: "Tailscale",
          description: "Expose Leash as a dedicated device on your tailnet.",
          binary_name: "leash-plugin-tailscale",
          installed: tailscaleState.installed,
          install_source: tailscaleState.install_source,
          binary_path: tailscaleState.binary_path ?? null,
          version: tailscaleState.version ?? null,
          enabled: tailscaleState.enabled,
          running: tailscaleState.state === "running" || tailscaleState.state === "needs_login",
        },
      ];
      return json(200, list);
    }
    if (url.pathname === "/api/plugins/tailscale/install" && req.method === "POST") {
      tailscaleState.installed = true;
      tailscaleState.install_source = "managed";
      tailscaleState.binary_path = "/home/dev/.config/leash/plugins/tailscale/leash-plugin-tailscale";
      tailscaleState.version = "0.2.0-test";
      return json(200, {
        plugin: {
          id: "tailscale",
          name: "Tailscale",
          description: "Expose Leash as a dedicated device on your tailnet.",
          binary_name: "leash-plugin-tailscale",
          installed: true,
          install_source: "managed",
          binary_path: tailscaleState.binary_path,
          version: tailscaleState.version,
          enabled: tailscaleState.enabled,
          running: false,
        },
        downloaded_from: "https://github.com/sougiovn/leash/releases/download/v0.2.0/leash-plugin-tailscale.tar.gz",
        sha256: "a".repeat(64),
      });
    }
    if (url.pathname === "/api/plugins/tailscale" && req.method === "DELETE") {
      tailscaleState.installed = false;
      tailscaleState.install_source = "not_installed";
      tailscaleState.binary_path = null;
      tailscaleState.version = null;
      tailscaleState.enabled = false;
      tailscaleState.state = "stopped";
      tailscaleState.url = null;
      tailscaleState.fqdn = null;
      tailscaleState.auth_url = null;
      return json(200, { ok: true, removed: true });
    }
    if (url.pathname === "/api/tailscale" && req.method === "GET") {
      return json(200, tailscaleState);
    }
    if (url.pathname === "/api/tailscale/connect" && req.method === "POST") {
      const body = (req.body ?? {}) as TailscaleConnectRequest;
      const host = (body.hostname ?? tailscaleState.hostname ?? "").trim().toLowerCase();
      if (!host) return json(400, { error: "Provide your desired Tailscale device hostname before connecting." });
      tailscaleState.hostname = host;
      if (body.allowed_users) tailscaleState.allowed_users = body.allowed_users;
      tailscaleState.enabled = true;
      if (body.auth_key) {
        tailscaleState.state = "running";
        tailscaleState.fqdn = `${host}.tailtest.ts.net`;
        tailscaleState.url = `https://${host}.tailtest.ts.net`;
        tailscaleState.owner_login = "owner@github";
        tailscaleState.auth_url = null;
      } else {
        tailscaleState.state = "needs_login";
        tailscaleState.auth_url = "https://login.tailscale.com/a/fake123";
      }
      return json(200, tailscaleState);
    }
    if (url.pathname === "/api/tailscale/disconnect" && req.method === "POST") {
      const _body = (req.body ?? {}) as TailscaleDisconnectRequest;
      tailscaleState.enabled = false;
      tailscaleState.state = "stopped";
      tailscaleState.url = null;
      tailscaleState.fqdn = null;
      tailscaleState.auth_url = null;
      return json(200, tailscaleState);
    }
    switch (url.pathname) {
      case "/api/status":
        return json(200, fakeStatus(options.protocolVersion === undefined ? PROTOCOL_VERSION : options.protocolVersion));
      case "/api/sessions":
        return json(
          200,
          (options.sessions ?? []).filter(
            (s) =>
              s.archived_at == null &&
              !(options.rooms ?? []).some((r) => r.members.some((m) => m.session_id === s.id)),
          ),
        );
      case "/api/rooms":
        return json(200, options.rooms ?? []);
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
