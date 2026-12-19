import { createDaemonConnection } from "../src/daemon/connection";
import { PROTOCOL_VERSION } from "../src/daemon/generated/protocol";
import type {
  AgentModelCatalog,
  DaemonEvent,
  DaemonStatus,
  PendingApproval,
  PendingElicitation,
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
    switch (url.pathname) {
      case "/api/status":
        return json(200, fakeStatus(options.protocolVersion === undefined ? PROTOCOL_VERSION : options.protocolVersion));
      case "/api/sessions":
        return json(200, options.sessions ?? []);
      case "/api/approvals":
        return json(200, options.approvals ?? []);
      case "/api/elicitations":
        return json(200, options.elicitations ?? []);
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
