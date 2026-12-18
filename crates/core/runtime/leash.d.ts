// Ambient TypeScript definitions for Leash scripted routines (Bun runtime).
// Materialized automatically at $LEASH_HOME/.runtime/leash.d.ts.

export interface LeashRoutineInfo {
  id: string;
  name: string;
  dir: string;
  cwd: string;
  slot?: number;
  manual?: boolean;
  trigger: string;
  eventSource?: string;
}

export interface LeashRoutineItem {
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

export interface LeashUpsertItemInput {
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

export interface LeashRoutineContext<TConfig = Record<string, unknown>> {
  routine: LeashRoutineInfo;
  config: TConfig;
  kv: {
    get<T = unknown>(key: string): Promise<T | null>;
    set(key: string, value: unknown): Promise<boolean>;
    delete(key: string): Promise<boolean>;
  };
  items: {
    get(key: string): Promise<LeashRoutineItem | null>;
    list(opts?: { includeDismissed?: boolean }): Promise<LeashRoutineItem[]>;
    upsert(input: LeashUpsertItemInput): Promise<LeashRoutineItem>;
    setStatus(key: string, status: string, reason?: string | null): Promise<boolean>;
    linkPr(key: string, prId: string): Promise<boolean>;
    findBySession(sessionId: string): Promise<LeashRoutineItem | null>;
    dismiss(key: string): Promise<boolean>;
  };
}

export interface LeashEvent<TPayload = Record<string, unknown>> {
  type: string;
  source: string;
  payload: TPayload;
}

export interface LeashSessionSummary {
  id: string;
  agent: string;
  cwd: string;
  title: string;
  status: string;
  [key: string]: unknown;
}

export interface LeashHostApi {
  sessions: {
    create(opts: {
      agent?: string;
      cwd?: string;
      title?: string;
      mode?: string | null;
      model?: string | null;
      effort?: string | null;
    }): Promise<LeashSessionSummary>;
    sendPrompt(sessionId: string, text: string): Promise<boolean>;
    get(sessionId: string): Promise<LeashSessionSummary | null>;
    list(): Promise<LeashSessionSummary[]>;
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
  const ctx: LeashRoutineContext;
  const leash: LeashHostApi;
}
