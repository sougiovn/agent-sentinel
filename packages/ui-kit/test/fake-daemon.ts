import { createDaemonConnection } from "../src/daemon/connection";
import { PROTOCOL_VERSION } from "../src/daemon/generated/protocol";
import type { DaemonEvent, DaemonStatus, SessionSummary } from "../src/daemon/generated/protocol";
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

  send(): void {}

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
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
}

export function fakeStatus(protocolVersion: number | null): DaemonStatus {
  return {
    pid: 4242,
    version: "test",
    protocol_version: protocolVersion,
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
    switch (url.pathname) {
      case "/api/status":
        return json(200, fakeStatus(options.protocolVersion === undefined ? PROTOCOL_VERSION : options.protocolVersion));
      case "/api/sessions":
        return json(200, options.sessions ?? []);
      case "/api/repos":
        return json(200, { repos: [], worktrees: [] });
      default:
        return json(200, []);
    }
  }) as typeof fetch;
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
    openExternal: () => {},
    copyText: async () => {},
    tokens,
    ...overrides,
  };
}

export function fakeConnection(platform: Platform, options: FakeDaemonOptions = {}) {
  return createDaemonConnection({ ...platform, fetch: fakeDaemonFetch(options) });
}
