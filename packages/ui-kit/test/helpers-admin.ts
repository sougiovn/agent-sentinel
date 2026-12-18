import { afterEach, beforeEach, expect, vi } from "vitest";
import { createComponent, render, type JSX } from "@solidjs/web";
import { flush } from "solid-js";
import { LeashProviders } from "../src/app/LeashApp";
import type { FeatureSlots } from "../src/features/context";
import { LeashFeatures } from "../src/features/LeashFeatures";
import type { Platform } from "../src/platform";
import { createDaemonConnection } from "../src/daemon/connection";
import { COMPOSER_DRAFTS_STORAGE_KEY, clearAllInMemoryDraftAttachments } from "../src/lib/composer-drafts";
import { FakeWebSocket, fakeDaemonFetch, fakePlatform, type FakeDaemonOptions, type FakeRequest } from "./fake-daemon";

// Each suite runs once per viewport instance in vitest.config.ts.
export const wide = () => window.innerWidth >= 1024;

/** `"METHOD /path"` → the JSON to answer, or a function of the request. */
export type Routes = Record<string, ((req: FakeRequest) => unknown) | object | string | number | boolean | null>;

export interface AdminMountOptions extends Omit<FakeDaemonOptions, "requests" | "handle"> {
  routes?: Routes;
  platform?: Partial<Platform>;
  slots?: Partial<FeatureSlots>;
}

export interface Mounted {
  requests: FakeRequest[];
  /** Every request as `METHOD origin/path`, to tell the local daemon from a remote one. */
  calls: string[];
  platform: Platform;
}

let container: HTMLDivElement | undefined;
let dispose: (() => void) | undefined;
let lastRequests: FakeRequest[] = [];

export function jsonError(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": "application/json" } });
}

const baseSlots: FeatureSlots = {
  renderDiff: (p) => {
    const el = document.createElement("p");
    el.dataset.testid = "diff";
    el.textContent = `${p.session.id} ${p.session.cwd}`;
    return el;
  },
  renderTerminal: (p) => {
    const el = document.createElement("p");
    el.dataset.testid = "terminal";
    el.textContent = p.terminalId;
    return el;
  },
};

/** Mounts `ui` under the providers and features, against a fake daemon answering `routes`. */
export function mountAdmin(ui: () => JSX.Element, options: AdminMountOptions = {}): Mounted {
  const requests: FakeRequest[] = [];
  const calls: string[] = [];
  lastRequests = requests;
  const platform = fakePlatform(options.platform);
  const routes = options.routes ?? {};
  const daemon = fakeDaemonFetch({
    ...options,
    requests,
    handle: (req) => {
      const route = routes[`${req.method} ${req.path}`];
      if (route === undefined) return undefined;
      return typeof route === "function" ? (route as (r: FakeRequest) => unknown)(req) : route;
    },
  });
  const fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://daemon.test");
    calls.push(`${init?.method ?? "GET"} ${url.origin}${url.pathname}`);
    return daemon(input, init);
  }) as typeof globalThis.fetch;
  const connection = createDaemonConnection({ ...platform, fetch });
  const slots: FeatureSlots = { ...baseSlots, ...options.slots };
  dispose = render(
    () =>
      createComponent(LeashProviders, {
        platform,
        connection,
        get children() {
          return createComponent(LeashFeatures, {
            slots,
            get children() {
              return ui();
            },
          });
        },
      }),
    container!,
  );
  return { requests, calls, platform };
}

/** Installs the fake WebSocket and a container per test, and cleans both up. */
export function useAdminTestEnv(): void {
  beforeEach(() => {
    localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
    clearAllInMemoryDraftAttachments();
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
    container = document.createElement("div");
    container.style.height = "100vh";
    document.body.appendChild(container);
  });
  afterEach(() => {
    dispose?.();
    dispose = undefined;
    container?.remove();
    container = undefined;
    vi.unstubAllGlobals();
    localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
    clearAllInMemoryDraftAttachments();
    history.replaceState(null, "", location.pathname + location.search);
  });
}

export const $ = (selector: string, root: ParentNode = document) => root.querySelector<HTMLElement>(selector);
export const $$ = (selector: string, root: ParentNode = document) => [...root.querySelectorAll<HTMLElement>(selector)];

export function buttons(label: string | RegExp, root: ParentNode = document): HTMLButtonElement[] {
  return [...root.querySelectorAll<HTMLButtonElement>("button")].filter((b) => {
    const text = (b.textContent ?? "").trim();
    return typeof label === "string" ? text === label : label.test(text);
  });
}

export function button(label: string | RegExp, root: ParentNode = document): HTMLButtonElement {
  const found = buttons(label, root);
  if (found.length === 0) throw new Error(`no button "${label}"`);
  return found[0]!;
}

/** Waits for a button to show up (overlays and lists render after a fetch). */
export function findButton(label: string | RegExp, root?: () => ParentNode | null): Promise<HTMLButtonElement> {
  return vi.waitFor(() => {
    const scope = root ? root() : document;
    expect(scope).not.toBeNull();
    return button(label, scope!);
  });
}

// Signal writes commit on the next flush; a user's next keystroke or tap always comes after it.
export function typeInto(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  el.focus();
  el.value = value;
  try {
    el.setSelectionRange(value.length, value.length);
  } catch {
    // number inputs have no selection
  }
  el.dispatchEvent(new InputEvent("input", { bubbles: true }));
  flush();
}

export function tap(el: HTMLElement): void {
  el.click();
  flush();
}

export function press(combo: { key: string; meta?: boolean; ctrl?: boolean; shift?: boolean }, target: EventTarget = window): void {
  target.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: combo.key,
      metaKey: combo.meta ?? false,
      ctrlKey: combo.ctrl ?? false,
      shiftKey: combo.shift ?? false,
      bubbles: true,
      cancelable: true,
    }),
  );
  flush();
}

export const sent = (method: string, path: string, requests: FakeRequest[] = lastRequests) =>
  requests.filter((r) => r.method === method && r.path === path);

export async function waitFor<T>(fn: () => T): Promise<T> {
  return vi.waitFor(fn);
}

export async function openStream(): Promise<FakeWebSocket> {
  const ws = await vi.waitFor(() => {
    const latest = FakeWebSocket.latest();
    expect(latest).toBeDefined();
    return latest!;
  });
  ws.open();
  return ws;
}
