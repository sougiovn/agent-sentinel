import type {
  AgentDiagnostic,
  AgentKind,
  AttachMultiplexerRequest,
  CreateSessionRequest,
  CreateTerminalRequest,
  DaemonStatus,
  DiffScope,
  DraftRequest,
  FileDiffDetail,
  HumanCommentRow,
  InstallAdapterResult,
  MultiplexerInfo,
  MyPr,
  PendingApproval,
  PermissionMode,
  PrEventRow,
  PrListEntry,
  RefreshResult,
  RemoteHostConfig,
  RemoteHostStatus,
  RepoView,
  ResolveCommentRequest,
  RoutineListEntry,
  RunRoutineResult,
  SentinelConfig,
  SessionDetail,
  SessionDiffSummary,
  SessionSummary,
  TerminalSummary,
  TicketRow,
  UpdateAgentConfigRequest,
  WatchPrRequest,
  WatchPrResult,
} from "./types";

export interface ActiveHostTarget {
  id: string; // "local" or remote host id
  name: string;
  baseUrl: string; // "" for local (relative paths), or e.g. "http://127.0.0.1:47832"
  token: string | null;
}

export const LOCAL_HOST_TARGET: ActiveHostTarget = {
  id: "local",
  name: "Local",
  baseUrl: "",
  token: null,
};

let activeHost: ActiveHostTarget = { ...LOCAL_HOST_TARGET };

export function getActiveHost(): ActiveHostTarget {
  return activeHost;
}

export function setActiveHost(host: ActiveHostTarget): void {
  activeHost = {
    id: host.id,
    name: host.name,
    baseUrl: host.baseUrl.replace(/\/+$/, ""),
    token: host.token ?? null,
  };
}

interface DaemonConnectionInfo {
  url: string;
  ws_url: string;
  token: string | null;
  sentinel_home: string;
  error: string | null;
}

type TauriInternals = { invoke: <T>(cmd: string, args?: unknown) => Promise<T> };

// In a plain browser (vite dev, served by the daemon) the local daemon is the page's own
// origin. Inside Tauri the page is served from tauri://localhost, so the shell hands over
// the daemon's loopback URL and token instead.
let localDaemon: { baseUrl: string; token: string | null } | null = null;

export async function initLocalDaemon(): Promise<string | null> {
  const tauri = (window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
  if (!tauri) return null;
  try {
    const info = await tauri.invoke<DaemonConnectionInfo>("daemon_connection");
    if (info.error) return info.error;
    localDaemon = { baseUrl: info.url.replace(/\/+$/, ""), token: info.token };
    return null;
  } catch (err) {
    return `Could not read the daemon connection from the app: ${String(err)}`;
  }
}

export function localDaemonOrigin(): string {
  return localDaemon?.baseUrl ?? window.location.origin;
}

function getLocalToken(): string | null {
  if (localDaemon) return localDaemon.token;
  const params = new URLSearchParams(window.location.search);
  return params.get("token") ?? localStorage.getItem("sentinel_token");
}

function appendTokenQuery(path: string, tok: string | null): string {
  if (!tok) return path;
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}token=${encodeURIComponent(tok)}`;
}

async function fetchJson<T>(
  url: string,
  tok: string | null,
  init?: RequestInit,
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (tok) headers["Authorization"] = `Bearer ${tok}`;

  const res = await fetch(appendTokenQuery(url, tok), { ...init, headers });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

async function localReq<T>(path: string, init?: RequestInit): Promise<T> {
  return fetchJson<T>(`${localDaemon?.baseUrl ?? ""}${path}`, getLocalToken(), init);
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  if (!activeHost.baseUrl) {
    return localReq<T>(path, init);
  }
  const base = activeHost.baseUrl.replace(/\/+$/, "");
  const tok = activeHost.token && activeHost.token.length > 0 ? activeHost.token : null;
  return fetchJson<T>(`${base}${path}`, tok, init);
}

export function wsUrl(path: string): string {
  if (!activeHost.baseUrl) {
    if (localDaemon) {
      const wsBase = localDaemon.baseUrl.replace(/^http:\/\//i, "ws://");
      return `${wsBase}${appendTokenQuery(path, getLocalToken())}`;
    }
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${window.location.host}${appendTokenQuery(path, getLocalToken())}`;
  }
  const base = activeHost.baseUrl.replace(/\/+$/, "");
  const wsBase = base
    .replace(/^https:\/\//i, "wss://")
    .replace(/^http:\/\//i, "ws://");
  const tok = activeHost.token && activeHost.token.length > 0 ? activeHost.token : null;
  return `${wsBase}${appendTokenQuery(path, tok)}`;
}

export function isTerminalSummary(
  value: SessionSummary | TerminalSummary,
): value is TerminalSummary {
  return "cols" in value && "rows" in value;
}

export const api = {
  // Status & Config
  status: () => req<DaemonStatus>("/api/status"),
  getConfig: () => req<SentinelConfig>("/api/config"),
  putConfig: (cfg: SentinelConfig) =>
    req<{ ok: boolean }>("/api/config", {
      method: "PUT",
      body: JSON.stringify(cfg),
    }),
  reloadConfig: () =>
    req<{ ok: boolean; error: string | null }>("/api/reload", {
      method: "POST",
    }),

  // Sessions & Approvals
  listApprovals: () => req<PendingApproval[]>("/api/approvals"),
  listSessions: () => req<SessionSummary[]>("/api/sessions"),
  createSession: (body: CreateSessionRequest) =>
    req<SessionSummary | TerminalSummary>("/api/sessions", {
      method: "POST",
      body: JSON.stringify({
        runtime_kind: "acp",
        permission_mode: "ask",
        ...body,
      }),
    }),
  getSession: (id: string) => req<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`),
  stopSession: (id: string) =>
    req<{ removed: boolean }>(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),
  sendPrompt: (id: string, text: string) =>
    req<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  cancelTurn: (id: string) =>
    req<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  pauseSession: (id: string, paused: boolean) =>
    req<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/pause`, {
      method: "POST",
      body: JSON.stringify({ paused }),
    }),
  setPermissionMode: (id: string, permissionMode: PermissionMode) =>
    req<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/permission-mode`, {
      method: "POST",
      body: JSON.stringify({ permission_mode: permissionMode }),
    }),
  cleanupWorktree: (id: string) =>
    req<{ ok: boolean; removed_path: string }>(
      `/api/sessions/${encodeURIComponent(id)}/cleanup-worktree`,
      { method: "POST" },
    ),
  resolveApproval: (sessionId: string, requestId: string, optionId: string | null) =>
    req<{ ok: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(requestId)}`,
      {
        method: "POST",
        body: JSON.stringify({ option_id: optionId }),
      },
    ),

  // Agents Diagnostics & Adapter Management
  agentDiagnostics: () => req<AgentDiagnostic[]>("/api/agents/diagnostics"),
  updateAgentConfig: (agent: AgentKind, body: UpdateAgentConfigRequest) =>
    req<{ ok: boolean }>(`/api/agents/${encodeURIComponent(agent)}/config`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  installAgentAdapter: (agent: AgentKind) =>
    req<InstallAdapterResult>(`/api/agents/${encodeURIComponent(agent)}/install-adapter`, {
      method: "POST",
    }),

  // Multiplexer Power-Ups
  listMultiplexers: () => req<MultiplexerInfo[]>("/api/multiplexers"),
  attachMultiplexer: (name: string, body?: AttachMultiplexerRequest) =>
    req<TerminalSummary>(`/api/multiplexers/${encodeURIComponent(name)}/attach`, {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    }),

  // Terminals
  listTerminals: () => req<TerminalSummary[]>("/api/terminals"),
  createTerminal: (body: CreateTerminalRequest) =>
    req<TerminalSummary>("/api/terminals", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  killTerminal: (id: string) =>
    req<{ removed: boolean }>(`/api/terminals/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // PRs, Comments & Drafts
  listPrs: () => req<PrListEntry[]>("/api/prs"),
  watchPrs: (body: WatchPrRequest) =>
    req<WatchPrResult[]>("/api/prs/watch", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  unwatchPr: (pr: string) =>
    req<{ removed: boolean }>(`/api/prs?pr=${encodeURIComponent(pr)}`, {
      method: "DELETE",
    }),
  listMyPrs: () => req<MyPr[]>("/api/prs/my"),
  checkPrs: (pr?: string) =>
    req<{ checked: string[] }>(
      pr ? `/api/prs/check?pr=${encodeURIComponent(pr)}` : "/api/prs/check",
      { method: "POST" },
    ),
  refreshPrs: () =>
    req<RefreshResult>("/api/prs/refresh", {
      method: "POST",
    }),
  prHistory: (pr: string) =>
    req<PrEventRow[]>(`/api/pr-history?pr=${encodeURIComponent(pr)}`),
  prComments: (pr: string) =>
    req<HumanCommentRow[]>(`/api/pr-comments?pr=${encodeURIComponent(pr)}`),
  savePrDraft: (body: DraftRequest) =>
    req<{ ok: boolean }>("/api/pr-draft", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  resolvePrComment: (pr: string, body: ResolveCommentRequest) =>
    req<{ ok: boolean }>(`/api/pr-resolve-comment?pr=${encodeURIComponent(pr)}`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // Tickets
  listTickets: () => req<TicketRow[]>("/api/tickets"),
  checkTickets: () =>
    req<{ tickets: string[] }>("/api/tickets/check", {
      method: "POST",
    }),
  dismissTicket: (key: string) =>
    req<{ removed: boolean }>(`/api/tickets/${encodeURIComponent(key)}/dismiss`, {
      method: "POST",
    }),

  // Routines
  listRoutines: () => req<RoutineListEntry[]>("/api/routines"),
  runRoutine: (id: string) =>
    req<RunRoutineResult>(`/api/routines/${encodeURIComponent(id)}/run`, {
      method: "POST",
    }),

  // Repos
  listRepos: () => req<RepoView>("/api/repos"),

  // Remote Hosts (always routed to local control daemon via localReq)
  listRemotes: () => localReq<RemoteHostStatus[]>("/api/remotes"),
  upsertRemote: (host: RemoteHostConfig) =>
    localReq<RemoteHostStatus>("/api/remotes", {
      method: "POST",
      body: JSON.stringify(host),
    }),
  deleteRemote: (id: string) =>
    localReq<{ removed: boolean }>(`/api/remotes/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  connectRemote: (id: string) =>
    localReq<RemoteHostStatus>(`/api/remotes/${encodeURIComponent(id)}/connect`, {
      method: "POST",
    }),
  disconnectRemote: (id: string) =>
    localReq<{ disconnected: boolean }>(`/api/remotes/${encodeURIComponent(id)}/disconnect`, {
      method: "POST",
    }),
  remoteToken: (id: string) =>
    localReq<{ token: string | null }>(`/api/remotes/${encodeURIComponent(id)}/token`),

  // Git Diff (works transparently on both Local and Remote active hosts)
  sessionDiff: (id: string, scope: DiffScope = "working", base?: string) => {
    const qs = new URLSearchParams({ scope });
    if (base) qs.set("base", base);
    return req<SessionDiffSummary>(`/api/sessions/${encodeURIComponent(id)}/diff?${qs.toString()}`);
  },
  sessionFileDiff: (id: string, path: string, scope: DiffScope = "working", base?: string) => {
    const qs = new URLSearchParams({ path, scope });
    if (base) qs.set("base", base);
    return req<FileDiffDetail>(
      `/api/sessions/${encodeURIComponent(id)}/diff/file?${qs.toString()}`,
    );
  },
  gitDiff: (cwd: string, scope: DiffScope = "working", base?: string) => {
    const qs = new URLSearchParams({ cwd, scope });
    if (base) qs.set("base", base);
    return req<SessionDiffSummary>(`/api/git/diff?${qs.toString()}`);
  },
  gitFileDiff: (cwd: string, path: string, scope: DiffScope = "working", base?: string) => {
    const qs = new URLSearchParams({ cwd, path, scope });
    if (base) qs.set("base", base);
    return req<FileDiffDetail>(`/api/git/diff/file?${qs.toString()}`);
  },
  stageFile: (cwd: string, path: string) =>
    req<{ ok: boolean }>("/api/git/stage", {
      method: "POST",
      body: JSON.stringify({ cwd, path }),
    }),
  unstageFile: (cwd: string, path: string) =>
    req<{ ok: boolean }>("/api/git/unstage", {
      method: "POST",
      body: JSON.stringify({ cwd, path }),
    }),
};

export function decodeBase64Bytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function encodeBase64Bytes(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}
