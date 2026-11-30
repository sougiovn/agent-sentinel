import type {
  AgentDiagnostic,
  AgentKind,
  AttachMultiplexerRequest,
  BotProfile,
  CreateBotRequest,
  CreateRoomRequest,
  CreateSessionRequest,
  CreateTerminalRequest,
  DaemonStatus,
  DiffScope,
  DraftRequest,
  FileDiffDetail,
  HumanCommentRow,
  InstallAdapterResult,
  MultiplexerInfo,
  PendingApproval,
  PermissionMode,
  PrListEntry,
  PromoteSessionToRoomRequest,
  PromptImage,
  PushSubscribeRequest,
  PushTestResult,
  PushVapidInfo,
  RefreshResult,
  RemoteHostConfig,
  RemoteHostStatus,
  RepoView,
  ResolveCommentRequest,
  RoomDetail,
  RoomSummary,
  RoutineListEntry,
  RunRoutineResult,
  SendPromptResult,
  SendRoomMessageRequest,
  SendRoomMessageResult,
  SessionDetail,
  SessionDiffSummary,
  SessionSummary,
  SyncBotFilesResult,
  TerminalSummary,
  TicketRow,
  UpdateBotRequest,
  UpdateRoomRequest,
} from "./types";

function normalizeBase(raw: string | undefined): string {
  const trimmed = (raw ?? "/").trim();
  if (!trimmed || trimmed === "/") return "/";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.endsWith("/") ? withLeading : `${withLeading}/`;
}

export const APP_BASE = normalizeBase(import.meta.env.BASE_URL);

const TOKEN_STORAGE_KEY = "sentinel_pwa_token";

// Auto-capture ?token= on initial load and strip it from the URL bar
function captureTokenFromQuery(): void {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    const token = url.searchParams.get("token");
    if (token && token.trim().length > 0) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token.trim());
      url.searchParams.delete("token");
      window.history.replaceState({}, "", url.toString());
    }
  } catch {
    // Ignore storage or history errors in restricted contexts
  }
}

captureTokenFromQuery();

export function getLocalToken(): string | null {
  try {
    const val = localStorage.getItem(TOKEN_STORAGE_KEY);
    return val && val.trim().length > 0 ? val.trim() : null;
  } catch {
    return null;
  }
}

export function setLocalToken(token: string | null): void {
  try {
    if (token && token.trim().length > 0) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token.trim());
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export function isUnauthorizedError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
}

export interface ActiveHostTarget {
  id: string;
  name: string;
  baseUrl: string; // "" for local (APP_BASE-prefixed), or e.g. "http://127.0.0.1:47832"
  token: string | null;
}

export const LOCAL_HOST_TARGET: ActiveHostTarget = {
  id: "local",
  name: "Local",
  baseUrl: "",
  token: null,
};

let activeHost: ActiveHostTarget = { ...LOCAL_HOST_TARGET };
let onUnauthorizedCallback: (() => void) | null = null;

export function setOnUnauthorized(cb: (() => void) | null): void {
  onUnauthorizedCallback = cb;
}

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

export function localPath(path: string): string {
  const clean = path.replace(/^\/+/, "");
  return `${APP_BASE}${clean}`;
}

function appendTokenQuery(url: string, tok: string | null): string {
  if (!tok) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}token=${encodeURIComponent(tok)}`;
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
    if (res.status === 401) {
      onUnauthorizedCallback?.();
    }
    const body = await res.json().catch(() => ({}));
    const msg = (body as { error?: string }).error ?? `HTTP ${res.status}`;
    throw new ApiError(res.status, msg);
  }
  return res.json() as Promise<T>;
}

async function localReq<T>(path: string, init?: RequestInit): Promise<T> {
  return fetchJson<T>(localPath(path), getLocalToken(), init);
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  if (!activeHost.baseUrl) {
    return localReq<T>(path, init);
  }
  const base = activeHost.baseUrl.replace(/\/+$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const tok = activeHost.token && activeHost.token.length > 0 ? activeHost.token : null;
  return fetchJson<T>(`${base}${cleanPath}`, tok, init);
}

export function wsUrl(path: string): string {
  if (!activeHost.baseUrl) {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const targetPath = localPath(path);
    return `${proto}//${window.location.host}${appendTokenQuery(targetPath, getLocalToken())}`;
  }
  const base = activeHost.baseUrl.replace(/\/+$/, "");
  const wsBase = base
    .replace(/^https:\/\//i, "wss://")
    .replace(/^http:\/\//i, "ws://");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const tok = activeHost.token && activeHost.token.length > 0 ? activeHost.token : null;
  return `${wsBase}${appendTokenQuery(cleanPath, tok)}`;
}

export function isTerminalSummary(
  value: SessionSummary | TerminalSummary,
): value is TerminalSummary {
  return "cols" in value && "rows" in value;
}

export const api = {
  // Status
  status: () => req<DaemonStatus>("api/status"),

  // Sessions & Approvals
  listApprovals: () => req<PendingApproval[]>("api/approvals"),
  listSessions: () => req<SessionSummary[]>("api/sessions"),
  createSession: (body: CreateSessionRequest) =>
    req<SessionSummary | TerminalSummary>("api/sessions", {
      method: "POST",
      body: JSON.stringify({
        runtime_kind: "acp",
        permission_mode: "ask",
        ...body,
      }),
    }),
  getSession: (id: string) => req<SessionDetail>(`api/sessions/${encodeURIComponent(id)}`),
  deleteSession: (id: string) =>
    req<{ removed: boolean }>(`api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),
  stopSession: (id: string) =>
    req<{ removed: boolean }>(`api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),
  sendPrompt: (id: string, text: string, images?: PromptImage[]) =>
    req<SendPromptResult>(`api/sessions/${encodeURIComponent(id)}/prompt`, {
      method: "POST",
      body: JSON.stringify(
        images && images.length > 0 ? { text, images } : { text },
      ),
    }),
  removeQueuedPrompt: (sessionId: string, queueId: string) =>
    req<{ ok: boolean; removed: boolean }>(
      `api/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(queueId)}`,
      { method: "DELETE" },
    ),
  clearPromptQueue: (sessionId: string) =>
    req<{ ok: boolean; cleared: number }>(
      `api/sessions/${encodeURIComponent(sessionId)}/queue`,
      { method: "DELETE" },
    ),
  drainPromptQueue: (sessionId: string) =>
    req<{ ok: boolean; started: boolean }>(
      `api/sessions/${encodeURIComponent(sessionId)}/queue/drain`,
      { method: "POST" },
    ),
  cancelTurn: (id: string) =>
    req<{ ok: boolean }>(`api/sessions/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  pauseSession: (id: string, paused: boolean) =>
    req<{ ok: boolean }>(`api/sessions/${encodeURIComponent(id)}/pause`, {
      method: "POST",
      body: JSON.stringify({ paused }),
    }),
  setPermissionMode: (id: string, permissionMode: PermissionMode) =>
    req<{ ok: boolean }>(`api/sessions/${encodeURIComponent(id)}/permission-mode`, {
      method: "POST",
      body: JSON.stringify({ permission_mode: permissionMode }),
    }),
  setSessionConfigOption: (id: string, configId: string, value: string) =>
    req<SessionSummary>(`api/sessions/${encodeURIComponent(id)}/config`, {
      method: "POST",
      body: JSON.stringify({ config_id: configId, value }),
    }),
  cleanupWorktree: (id: string) =>
    req<{ ok: boolean; removed_path: string }>(
      `api/sessions/${encodeURIComponent(id)}/cleanup-worktree`,
      { method: "POST" },
    ),
  resolveApproval: (sessionId: string, requestId: string, optionId: string | null) =>
    req<{ ok: boolean }>(
      `api/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(requestId)}`,
      {
        method: "POST",
        body: JSON.stringify({ option_id: optionId }),
      },
    ),

  // Agents Diagnostics & Multiplexers
  agentDiagnostics: () => req<AgentDiagnostic[]>("api/agents/diagnostics"),
  installAgentAdapter: (agent: AgentKind) =>
    req<InstallAdapterResult>(`api/agents/${encodeURIComponent(agent)}/install-adapter`, {
      method: "POST",
    }),
  listMultiplexers: () => req<MultiplexerInfo[]>("api/multiplexers"),
  attachMultiplexer: (name: string, body?: AttachMultiplexerRequest) =>
    req<TerminalSummary>(`api/multiplexers/${encodeURIComponent(name)}/attach`, {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    }),

  // Terminals
  listTerminals: () => req<TerminalSummary[]>("api/terminals"),
  createTerminal: (body: CreateTerminalRequest) =>
    req<TerminalSummary>("api/terminals", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  killTerminal: (id: string) =>
    req<{ removed: boolean }>(`api/terminals/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // PRs, Comments & Drafts
  listPrs: () => req<PrListEntry[]>("api/prs"),
  refreshPrs: () =>
    req<RefreshResult>("api/prs/refresh", {
      method: "POST",
    }),
  checkPrs: (pr?: string) =>
    req<{ checked: string[] }>(
      pr ? `api/prs/check?pr=${encodeURIComponent(pr)}` : "api/prs/check",
      { method: "POST" },
    ),
  prComments: (pr: string) =>
    req<HumanCommentRow[]>(`api/pr-comments?pr=${encodeURIComponent(pr)}`),
  savePrDraft: (body: DraftRequest) =>
    req<{ ok: boolean }>("api/pr-draft", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  resolvePrComment: (pr: string, body: ResolveCommentRequest) =>
    req<{ ok: boolean }>(`api/pr-resolve-comment?pr=${encodeURIComponent(pr)}`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // Tickets
  listTickets: () => req<TicketRow[]>("api/tickets"),
  checkTickets: () =>
    req<{ tickets: string[] }>("api/tickets/check", {
      method: "POST",
    }),
  dismissTicket: (key: string) =>
    req<{ removed: boolean }>(`api/tickets/${encodeURIComponent(key)}/dismiss`, {
      method: "POST",
    }),

  // Routines
  listRoutines: () => req<RoutineListEntry[]>("api/routines"),
  runRoutine: (id: string) =>
    req<RunRoutineResult>(`api/routines/${encodeURIComponent(id)}/run`, {
      method: "POST",
    }),

  // Repos
  listRepos: () => req<RepoView>("api/repos"),

  // Remote Hosts (always routed to local daemon via localReq)
  listRemotes: () => localReq<RemoteHostStatus[]>("api/remotes"),
  upsertRemote: (host: RemoteHostConfig) =>
    localReq<RemoteHostStatus>("api/remotes", {
      method: "POST",
      body: JSON.stringify(host),
    }),
  deleteRemote: (id: string) =>
    localReq<{ removed: boolean }>(`api/remotes/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  connectRemote: (id: string) =>
    localReq<RemoteHostStatus>(`api/remotes/${encodeURIComponent(id)}/connect`, {
      method: "POST",
    }),
  disconnectRemote: (id: string) =>
    localReq<{ disconnected: boolean }>(`api/remotes/${encodeURIComponent(id)}/disconnect`, {
      method: "POST",
    }),
  remoteToken: (id: string) =>
    localReq<{ token: string | null }>(`api/remotes/${encodeURIComponent(id)}/token`),

  // Git Diff
  sessionDiff: (id: string, scope: DiffScope = "working", base?: string) => {
    const qs = new URLSearchParams({ scope });
    if (base) qs.set("base", base);
    return req<SessionDiffSummary>(`api/sessions/${encodeURIComponent(id)}/diff?${qs.toString()}`);
  },
  sessionFileDiff: (id: string, path: string, scope: DiffScope = "working", base?: string) => {
    const qs = new URLSearchParams({ path, scope });
    if (base) qs.set("base", base);
    return req<FileDiffDetail>(
      `api/sessions/${encodeURIComponent(id)}/diff/file?${qs.toString()}`,
    );
  },
  gitDiff: (cwd: string, scope: DiffScope = "working", base?: string) => {
    const qs = new URLSearchParams({ cwd, scope });
    if (base) qs.set("base", base);
    return req<SessionDiffSummary>(`api/git/diff?${qs.toString()}`);
  },
  gitFileDiff: (cwd: string, path: string, scope: DiffScope = "working", base?: string) => {
    const qs = new URLSearchParams({ cwd, path, scope });
    if (base) qs.set("base", base);
    return req<FileDiffDetail>(`api/git/diff/file?${qs.toString()}`);
  },
  stageFile: (cwd: string, path: string) =>
    req<{ ok: boolean }>("api/git/stage", {
      method: "POST",
      body: JSON.stringify({ cwd, path }),
    }),
  unstageFile: (cwd: string, path: string) =>
    req<{ ok: boolean }>("api/git/unstage", {
      method: "POST",
      body: JSON.stringify({ cwd, path }),
    }),

  // Web Push (PWA)
  pushVapidKey: () => req<PushVapidInfo>("api/push/vapid-key"),
  pushSubscribe: (body: PushSubscribeRequest) =>
    req<{ ok: boolean; subscription_count: number }>("api/push/subscribe", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  pushUnsubscribe: (endpoint: string) =>
    req<{ removed: boolean }>("api/push/unsubscribe", {
      method: "POST",
      body: JSON.stringify({ endpoint }),
    }),
  pushTest: () =>
    req<PushTestResult>("api/push/test", {
      method: "POST",
    }),

  // Multi-Agent Bots & Rooms
  listBots: () => req<BotProfile[]>("api/bots"),
  createBot: (body: CreateBotRequest) =>
    req<BotProfile>("api/bots", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateBot: (id: string, body: UpdateBotRequest) =>
    req<BotProfile>(`api/bots/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteBot: (id: string) =>
    req<{ deleted: boolean }>(`api/bots/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  syncBotFiles: (opts?: { cwd?: string; overwrite_existing?: boolean }) =>
    req<SyncBotFilesResult>("api/bots/sync-files", {
      method: "POST",
      body: JSON.stringify(opts ?? {}),
    }),

  listRooms: () => req<RoomSummary[]>("api/rooms"),
  getRoom: (id: string) => req<RoomDetail>(`api/rooms/${encodeURIComponent(id)}`),
  createRoom: (body: CreateRoomRequest) =>
    req<RoomSummary>("api/rooms", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateRoom: (id: string, body: UpdateRoomRequest) =>
    req<RoomSummary>(`api/rooms/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteRoom: (id: string) =>
    req<{ deleted: boolean }>(`api/rooms/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  addRoomMember: (roomId: string, botId: string, handle?: string) =>
    req<RoomSummary>(`api/rooms/${encodeURIComponent(roomId)}/members`, {
      method: "POST",
      body: JSON.stringify({ bot_id: botId, handle: handle || undefined }),
    }),
  removeRoomMember: (roomId: string, handle: string) =>
    req<RoomSummary>(
      `api/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(handle)}`,
      { method: "DELETE" },
    ),
  sendRoomMessage: (roomId: string, body: SendRoomMessageRequest) =>
    req<SendRoomMessageResult>(`api/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  stopRoom: (roomId: string) =>
    req<RoomSummary>(`api/rooms/${encodeURIComponent(roomId)}/stop`, {
      method: "POST",
    }),
  continueRoomHandoff: (roomId: string) =>
    req<RoomSummary>(`api/rooms/${encodeURIComponent(roomId)}/continue`, {
      method: "POST",
    }),
  promoteSessionToRoom: (sessionId: string, body: PromoteSessionToRoomRequest) =>
    req<RoomSummary>(`api/sessions/${encodeURIComponent(sessionId)}/promote-room`, {
      method: "POST",
      body: JSON.stringify(body),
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
