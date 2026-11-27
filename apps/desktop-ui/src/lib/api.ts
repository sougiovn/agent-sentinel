import type {
  AgentKind,
  DaemonStatus,
  SessionDetail,
  SessionSummary,
  TerminalSummary,
} from "./types";

function getToken(): string | null {
  const params = new URLSearchParams(window.location.search);
  return params.get("token") ?? localStorage.getItem("sentinel_token");
}

function authQuery(): string {
  const tok = getToken();
  return tok ? `?token=${encodeURIComponent(tok)}` : "";
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const tok = getToken();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (tok) headers["Authorization"] = `Bearer ${tok}`;

  const res = await fetch(path, { ...init, headers });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export function wsUrl(path: string): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}${path}${authQuery()}`;
}

export const api = {
  status: () => req<DaemonStatus>("/api/status"),
  listSessions: () => req<SessionSummary[]>("/api/sessions"),
  createSession: (body: { agent: AgentKind; cwd: string; title?: string }) =>
    req<SessionSummary>("/api/sessions", {
      method: "POST",
      body: JSON.stringify({ ...body, runtime_kind: "acp" }),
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
  resolveApproval: (sessionId: string, requestId: string, optionId: string | null) =>
    req<{ ok: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(requestId)}`,
      {
        method: "POST",
        body: JSON.stringify({ option_id: optionId }),
      },
    ),

  listTerminals: () => req<TerminalSummary[]>("/api/terminals"),
  createTerminal: (body: {
    cwd: string;
    cols?: number;
    rows?: number;
    command?: string[];
    session_id?: string;
    title?: string;
  }) =>
    req<TerminalSummary>("/api/terminals", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  killTerminal: (id: string) =>
    req<{ removed: boolean }>(`/api/terminals/${encodeURIComponent(id)}`, { method: "DELETE" }),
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
