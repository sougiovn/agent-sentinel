import { render } from "@solidjs/web";
import { createComponent, flush } from "solid-js";
import type { JSX } from "@solidjs/web";
import { vi } from "vitest";
import { SentinelProviders } from "../src/app/SentinelApp";
import { createDaemonConnection } from "../src/daemon/connection";
import type { DiffFileSummary, FileDiffDetail, SessionDiffSummary } from "../src/daemon/generated/protocol";
import type { TerminalEngine, TerminalEngineFactory, TerminalEngineHandlers } from "../src/features/terminal/engine";
import { FakeWebSocket, fakeDaemonFetch, fakePlatform, type FakeDaemonOptions } from "./fake-daemon";

export const TOKEN = "tok-123";

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
}

/** FakeWebSocket that keeps what the UI sent and can feed it server messages. */
export class RecordingWebSocket extends FakeWebSocket {
  sent: unknown[] = [];

  override send(data?: unknown): void {
    this.sent.push(typeof data === "string" ? JSON.parse(data) : data);
  }

  receive(msg: unknown): void {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(msg) }));
  }
}

export interface Harness {
  requests: RecordedRequest[];
  dispose(): void;
}

/**
 * Renders `ui` under the providers against a fake daemon that wants `TOKEN`. `handle` answers a
 * request (with its query) before the fake daemon's defaults.
 */
export function mountWithDaemon(
  ui: () => JSX.Element,
  options: { handle?: (req: RecordedRequest) => unknown; daemon?: FakeDaemonOptions } = {},
): Harness {
  const requests: RecordedRequest[] = [];
  const base = fakeDaemonFetch({ requireToken: TOKEN, ...options.daemon });
  const fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://daemon.test");
    const query: Record<string, string> = {};
    url.searchParams.forEach((v, k) => {
      if (k !== "token") query[k] = v;
    });
    const req: RecordedRequest = {
      method: init?.method ?? "GET",
      path: url.pathname,
      query,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    requests.push(req);
    const custom = options.handle?.(req);
    if (custom === undefined) return base(input, init);
    return Promise.resolve(
      custom instanceof Response
        ? custom
        : new Response(JSON.stringify(custom), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
  }) as typeof globalThis.fetch;

  const platform = fakePlatform({ localDaemon: async () => ({ baseUrl: "http://daemon.test", token: TOKEN }) });
  const connection = createDaemonConnection({ ...platform, fetch });
  const container = document.createElement("div");
  container.style.height = "100vh";
  container.style.display = "flex";
  container.style.flexDirection = "column";
  document.body.appendChild(container);
  const disposeRender = render(
    () =>
      createComponent(SentinelProviders, {
        platform,
        connection,
        get children() {
          return ui();
        },
      }),
    container,
  );
  return {
    requests,
    dispose() {
      disposeRender();
      container.remove();
    },
  };
}

export function installSockets(): void {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", RecordingWebSocket);
}

export async function terminalSocket(id: string): Promise<RecordingWebSocket> {
  return vi.waitFor(() => {
    const ws = FakeWebSocket.instances.find((w) => w.url.includes(`/ws/terminals/${id}`));
    if (!ws) throw new Error(`no socket for terminal ${id}`);
    return ws as RecordingWebSocket;
  });
}

export interface FakeEngine extends TerminalEngine {
  host: HTMLElement;
  handlers: TerminalEngineHandlers;
  writes: string[];
  destroyed: boolean;
}

/** An emulator stand-in: records what is written (decoded as text) and exposes its callbacks. */
export function fakeEngines(): { factory: TerminalEngineFactory; engines: FakeEngine[] } {
  const engines: FakeEngine[] = [];
  const decoder = new TextDecoder();
  const factory: TerminalEngineFactory = async (host, handlers) => {
    const engine: FakeEngine = {
      host,
      handlers,
      writes: [],
      destroyed: false,
      cols: 80,
      rows: 24,
      write(data) {
        this.writes.push(typeof data === "string" ? data : decoder.decode(data));
      },
      focus() {},
      destroy() {
        this.destroyed = true;
      },
    };
    engines.push(engine);
    return engine;
  };
  return { factory, engines };
}

export function file(path: string, extra: Partial<DiffFileSummary> = {}): DiffFileSummary {
  return { path, status: "modified", staged: false, unstaged: true, additions: 1, deletions: 1, binary: false, ...extra };
}

export function summary(files: DiffFileSummary[], extra: Partial<SessionDiffSummary> = {}): SessionDiffSummary {
  return {
    cwd: "/repo",
    scope: "working",
    branch: "feat/x",
    base_ref: "main",
    files,
    total_additions: files.reduce((n, f) => n + f.additions, 0),
    total_deletions: files.reduce((n, f) => n + f.deletions, 0),
    ...extra,
  };
}

export function fileDetail(f: DiffFileSummary): FileDiffDetail {
  return {
    file: f,
    truncated: false,
    hunks: [
      {
        header: `@@ -1,2 +1,2 @@ ${f.path}`,
        old_start: 1,
        old_lines: 2,
        new_start: 1,
        new_lines: 2,
        lines: [
          { kind: "context", old_line: 1, new_line: 1, content: "same" },
          { kind: "delete", old_line: 2, new_line: null, content: `old ${f.path}` },
          { kind: "add", old_line: null, new_line: 2, content: `new ${f.path}` },
        ],
      },
    ],
  };
}

export const $ = (selector: string, root: ParentNode = document) => root.querySelector<HTMLElement>(selector);
export const $$ = (selector: string, root: ParentNode = document) => [...root.querySelectorAll<HTMLElement>(selector)];

export function tap(el: Element | null) {
  if (!el) throw new Error("nothing to tap");
  (el as HTMLElement).click();
  flush();
}

export function buttonByText(text: string, root: ParentNode = document): HTMLButtonElement {
  const found = [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => (b.textContent ?? "").trim() === text);
  if (!found) throw new Error(`no button "${text}"`);
  return found;
}

export function key(k: string, target: EventTarget = document.body) {
  target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  flush();
}

export const b64 = (text: string) => btoa(text);
