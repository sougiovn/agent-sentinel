// Ambient TypeScript definitions for Agent Sentinel scripted routines (Bun runtime).
// Materialized automatically at $SENTINEL_HOME/.runtime/sentinel.d.ts.

export interface SentinelRoutineInfo {
  id: string;
  name: string;
  dir: string;
  cwd: string;
  slot?: number;
  manual?: boolean;
  trigger: string;
  eventSource?: string;
}

export interface SentinelRoutineItem {
  routine_id: string;
  item_key: string;
  title: string;
  url: string | null;
  status: string;
  reason: string | null;
  session_id: string | null;
  pr_id: string | null;
  cwd: string | null;
  metadata: unknown | null;
  created_at: number;
  updated_at: number;
  dismissed: boolean;
}

export interface SentinelUpsertItemInput {
  key: string;
  title?: string;
  url?: string | null;
  status?: string;
  reason?: string | null;
  session_id?: string | null;
  pr_id?: string | null;
  cwd?: string | null;
  metadata?: unknown;
}

export interface SentinelRoutineContext<TConfig = Record<string, unknown>> {
  routine: SentinelRoutineInfo;
  config: TConfig;
  kv: {
    get<T = unknown>(key: string): Promise<T | null>;
    set(key: string, value: unknown): Promise<boolean>;
    delete(key: string): Promise<boolean>;
  };
  items: {
    get(key: string): Promise<SentinelRoutineItem | null>;
    list(opts?: { includeDismissed?: boolean }): Promise<SentinelRoutineItem[]>;
    upsert(input: SentinelUpsertItemInput): Promise<SentinelRoutineItem>;
    setStatus(key: string, status: string, reason?: string | null): Promise<boolean>;
    linkPr(key: string, prId: string): Promise<boolean>;
    findBySession(sessionId: string): Promise<SentinelRoutineItem | null>;
    dismiss(key: string): Promise<boolean>;
  };
}

export interface SentinelEvent<TPayload = Record<string, unknown>> {
  type: string;
  source: string;
  payload: TPayload;
}

export interface SentinelSessionSummary {
  id: string;
  agent: string;
  cwd: string;
  title: string;
  status: string;
  [key: string]: unknown;
}

export interface SentinelHostApi {
  sessions: {
    create(opts: {
      agent?: string;
      cwd?: string;
      title?: string;
      mode?: string | null;
      model?: string | null;
      effort?: string | null;
    }): Promise<SentinelSessionSummary>;
    sendPrompt(sessionId: string, text: string): Promise<boolean>;
    get(sessionId: string): Promise<SentinelSessionSummary | null>;
    list(): Promise<SentinelSessionSummary[]>;
  };
  prs: {
    watch(opts: {
      prs: string[];
      agent?: string;
      session_id?: string | null;
      cwd?: string;
      include_existing?: boolean;
      start_now?: boolean;
    }): Promise<unknown[]>;
    unwatch(prId: string): Promise<boolean>;
    list(): Promise<unknown[]>;
  };
  notify(opts: {
    event?: string;
    title: string;
    body: string;
    session_id?: string | null;
    url?: string | null;
    link?: string | null;
  }): Promise<boolean>;
  emit(name: string, payload?: unknown): Promise<boolean>;
}

declare global {
  const ctx: SentinelRoutineContext;
  const sentinel: SentinelHostApi;
}
