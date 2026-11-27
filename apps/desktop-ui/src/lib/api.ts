import type {
  AgentDiagnostic,
  AgentKind,
  AttachMultiplexerRequest,
  CreateSessionRequest,
  CreateTerminalRequest,
  DaemonStatus,
  DraftRequest,
  HumanCommentRow,
  InstallAdapterResult,
  MultiplexerInfo,
  MyPr,
  PendingApproval,
  PermissionMode,
  PrEventRow,
  PrListEntry,
  RefreshResult,
  RepoView,
  ResolveCommentRequest,
  RoutineListEntry,
  RunRoutineResult,
  SentinelConfig,
  SessionDetail,
  SessionSummary,
  TerminalSummary,
  TicketRow,
  UpdateAgentConfigRequest,
  WatchPrRequest,
  WatchPrResult,
} from "./types";

function getToken(): string | null {
  const params = new URLSearchParams(window.location.search);
  return params.get("token") ?? localStorage.getItem("sentinel_token");
}

function appendTokenQuery(path: string): string {
  const tok = getToken();
  if (!tok) return path;
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}token=${encodeURIComponent(tok)}`;
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const tok = getToken();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (tok) headers["Authorization"] = `Bearer ${tok}`;

  const res = await fetch(appendTokenQuery(path), { ...init, headers });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export function wsUrl(path: string): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}${appendTokenQuery(path)}`;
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
