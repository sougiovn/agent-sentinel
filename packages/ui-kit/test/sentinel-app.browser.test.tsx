import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { SentinelApp, type ShellView } from "../src/app/SentinelApp";
import { SIDEBAR_STORAGE_KEY } from "../src/components/chrome";
import type { DaemonTarget } from "../src/daemon/client";
import { createDaemonConnection } from "../src/daemon/connection";
import { useSessions } from "../src/daemon/context";
import type { Platform } from "../src/platform";
import { FakeWebSocket, fakeConnection, fakeNetwork, fakePlatform, type FakeDaemonOptions } from "./fake-daemon";
import { session } from "./fixtures";

// The suite runs once per viewport instance in vitest.config.ts.
const wide = window.innerWidth >= 1024;

function SessionCount() {
  const sessions = useSessions();
  return <p data-testid="session-count">{sessions().length}</p>;
}

function views(count: number): ShellView[] {
  const all: ShellView[] = [
    { id: "sessions", label: "Sessions", icon: "◈", render: () => <SessionCount /> },
    { id: "prs", label: "PRs", icon: "⎇", render: () => <p data-testid="view-prs">prs</p> },
    { id: "tickets", label: "Tickets", icon: "✎", render: () => <p>tickets</p> },
    { id: "routines", label: "Routines", icon: "↻", render: () => <p>routines</p> },
    { id: "repos", label: "Repos", icon: "▦", render: () => <p>repos</p> },
    { id: "agents", label: "Agents", icon: "◉", render: () => <p>agents</p> },
    { id: "settings", label: "Settings", icon: "⚙", render: () => <p data-testid="view-settings">settings</p> },
  ];
  return all.slice(0, count);
}

let container: HTMLDivElement;
let dispose: (() => void) | undefined;

function mount(options: FakeDaemonOptions & { views?: number } = {}, overrides: Partial<Platform> = {}) {
  const platform = fakePlatform(overrides);
  const connection = fakeConnection(platform, options);
  dispose = render(
    () => <SentinelApp platform={platform} connection={connection} views={views(options.views ?? 4)} />,
    container,
  );
  return { platform, connection };
}

/**
 * A local daemon that can restart: `restart` brings it up at another address and token (like
 * `sentinel restart` does) and `stop` takes it down; the platform resolves whatever runs now.
 */
function mountRestartable(first: FakeDaemonOptions, overrides: Partial<Platform> = {}) {
  const net = fakeNetwork();
  let target: DaemonTarget | null = { baseUrl: "http://a.test", token: "t1" };
  net.up("http://a.test", { requireToken: "t1", ...first });
  const platform = fakePlatform({
    localDaemon: async () => {
      if (!target) throw new Error("The Sentinel daemon is not running.");
      return target;
    },
    ...overrides,
  });
  const connection = createDaemonConnection({ ...platform, fetch: net.fetch });
  dispose = render(() => <SentinelApp platform={platform} connection={connection} views={views(4)} />, container);
  return {
    connection,
    restart(baseUrl: string, token: string, options: FakeDaemonOptions = {}) {
      if (target) net.down(target.baseUrl);
      net.up(baseUrl, { requireToken: token, ...options });
      target = { baseUrl, token };
    },
    stop() {
      if (target) net.down(target.baseUrl);
      target = null;
    },
  };
}

async function openStream(url: string): Promise<FakeWebSocket> {
  const ws = await vi.waitFor(() => {
    const latest = FakeWebSocket.latest();
    expect(latest?.url).toBe(url);
    return latest!;
  });
  ws.open();
  return ws;
}

function sessionCount(): string | null | undefined {
  return $('[data-testid="session-count"]')?.textContent;
}

const $ = (selector: string) => container.querySelector(selector);

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  container = document.createElement("div");
  container.style.height = "100vh";
  document.body.appendChild(container);
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  container.remove();
  localStorage.removeItem(SIDEBAR_STORAGE_KEY);
  vi.unstubAllGlobals();
  history.replaceState(null, "", location.pathname + location.search);
});

describe("<SentinelApp>", () => {
  test(wide ? "shows a sidebar on wide screens" : "shows bottom tabs on narrow screens", async () => {
    mount({ views: 4 });
    await vi.waitFor(() => expect($('[data-testid="session-count"]')).not.toBeNull());
    if (wide) {
      expect($('[data-nav="sidebar"]')).not.toBeNull();
      expect($('[data-nav="tabs"]')).toBeNull();
    } else {
      expect($('[data-nav="tabs"]')).not.toBeNull();
      expect($('[data-nav="sidebar"]')).toBeNull();
    }
  });

  test("narrow screens move extra views into More", async () => {
    mount({ views: 7 });
    await vi.waitFor(() => expect($("[data-shell]")).not.toBeNull());
    if (wide) {
      expect(container.querySelectorAll('[data-nav="sidebar"] [data-view]')).toHaveLength(7);
      return;
    }
    const tabIds = [...container.querySelectorAll('[data-nav="tabs"] [data-view]')].map((el) =>
      el.getAttribute("data-view"),
    );
    expect(tabIds).toEqual(["sessions", "prs", "tickets", "routines", "more"]);
  });

  test("navigates between views and writes the hash", async () => {
    mount({ views: 4 });
    const prsButton = await vi.waitFor(() => {
      const el = container.querySelector<HTMLButtonElement>('[data-view="prs"]');
      expect(el).not.toBeNull();
      return el!;
    });
    prsButton.click();
    await vi.waitFor(() => expect($('[data-testid="view-prs"]')).not.toBeNull());
    expect(location.hash).toBe("#/prs");
  });

  test("mirrors daemon events into the store", async () => {
    mount({ sessions: [session("a")] });
    await vi.waitFor(() => expect($('[data-testid="session-count"]')?.textContent).toBe("1"));
    const ws = FakeWebSocket.latest()!;
    ws.open();
    ws.emit({ type: "session_updated", session: session("b") });
    await vi.waitFor(() => expect($('[data-testid="session-count"]')?.textContent).toBe("2"));
    ws.emit({ type: "session_removed", session_id: "a" });
    await vi.waitFor(() => expect($('[data-testid="session-count"]')?.textContent).toBe("1"));
  });

  test("a window on another machine (PWA) never reports focus", async () => {
    mount();
    const ws = await vi.waitFor(() => {
      const latest = FakeWebSocket.latest();
      expect(latest).toBeDefined();
      return latest!;
    });
    ws.open();
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
    expect(ws.sent).toEqual([]);
  });

  test("tells the local daemon whether the window is focused, on connect and on focus changes", async () => {
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      mount({}, { sameMachineAsDaemon: true });
      const ws = await vi.waitFor(() => {
        const latest = FakeWebSocket.latest();
        expect(latest).toBeDefined();
        return latest!;
      });
      expect(ws.sent).toEqual([]);
      ws.open();
      expect(ws.sent).toEqual([{ type: "client_state", focused: document.visibilityState !== "hidden" }]);

      ws.sent = [];
      hasFocus.mockReturnValue(false);
      window.dispatchEvent(new Event("blur"));
      hasFocus.mockReturnValue(true);
      window.dispatchEvent(new Event("focus"));
      const visible = document.visibilityState !== "hidden";
      expect(ws.sent).toEqual([
        { type: "client_state", focused: false },
        { type: "client_state", focused: visible },
      ]);
    } finally {
      hasFocus.mockRestore();
    }
  });

  test("a notification toast opens its link, and the app sends no OS notification itself", async () => {
    const notify = vi.fn();
    mount({ views: 4 }, { notify } as Partial<Platform>);
    await vi.waitFor(() => expect($('[data-testid="session-count"]')).not.toBeNull());
    const ws = FakeWebSocket.latest()!;
    ws.open();
    ws.emit({
      type: "notification",
      event: "turnFinished",
      title: "Agent finished",
      body: "Stop reason: EndTurn",
      session_id: "s1",
      url: null,
      link: "prs/o%2Fr%231",
    });
    const open = await vi.waitFor(() => {
      const button = [...container.querySelectorAll<HTMLButtonElement>("[data-toast] button")].find(
        (b) => b.textContent === "Open",
      );
      expect(button).toBeDefined();
      return button!;
    });
    open.click();
    await vi.waitFor(() => expect($('[data-testid="view-prs"]')).not.toBeNull());
    expect(location.hash).toBe("#/prs");
    expect($("[data-toast]")).toBeNull();
    expect(notify).not.toHaveBeenCalled();
  });

  test("does not toast for the session already open, and toasts for it again once left", async () => {
    history.replaceState(null, "", "#/session/b");
    mount({ sessions: [session("a"), session("b")] });
    await vi.waitFor(() => expect($('[data-testid="session-count"]')?.textContent).toBe("2"));
    const ws = FakeWebSocket.latest()!;
    ws.open();

    const notify = (sessionId: string, title: string) =>
      ws.emit({
        type: "notification",
        event: "turnFinished",
        title,
        body: "Stop reason: EndTurn",
        session_id: sessionId,
        url: null,
        link: `session/${sessionId}`,
      });

    notify("b", "B finished");
    await new Promise((r) => setTimeout(r, 50));
    expect($("[data-toast]")).toBeNull();

    // Another session still notifies: B was the one on screen, not every session.
    notify("a", "A finished");
    await vi.waitFor(() => expect($("[data-toast]")?.textContent).toContain("A finished"));

    const prs = container.querySelector<HTMLButtonElement>('[data-view="prs"]');
    expect(prs).not.toBeNull();
    prs!.click();
    await vi.waitFor(() => expect($('[data-testid="view-prs"]')).not.toBeNull());
    notify("b", "B finished again");
    await vi.waitFor(() =>
      expect([...container.querySelectorAll("[data-toast]")].map((el) => el.textContent).join(" ")).toContain(
        "B finished again",
      ),
    );
  });

  test("does not toast for the room already open", async () => {
    history.replaceState(null, "", "#/room/r1");
    mount();
    await vi.waitFor(() => expect($('[data-testid="session-count"]')).not.toBeNull());
    const ws = FakeWebSocket.latest()!;
    ws.open();
    ws.emit({
      type: "notification",
      event: "room_human_mention",
      title: "@you in Room",
      body: "What do you think?",
      session_id: null,
      url: null,
      link: "room/r1",
    });
    await new Promise((r) => setTimeout(r, 50));
    expect($("[data-toast]")).toBeNull();
  });

  test("shows the protocol banner when the daemon speaks another version", async () => {
    mount({ protocolVersion: 0 });
    await vi.waitFor(() => expect($('[data-banner="protocol"]')).not.toBeNull());
    expect($('[data-banner="protocol"]')?.textContent).toContain("Protocol mismatch");
  });

  test("no protocol banner when versions match", async () => {
    mount();
    await vi.waitFor(() => expect($('[data-testid="session-count"]')).not.toBeNull());
    await new Promise((r) => setTimeout(r, 50));
    expect($('[data-banner="protocol"]')).toBeNull();
  });

  test("asks for a token on 401 and reconnects with it", async () => {
    const { platform } = mount({ requireToken: "s3cret" });
    const input = await vi.waitFor(() => {
      const el = container.querySelector<HTMLInputElement>('[data-screen="auth"] input');
      expect(el).not.toBeNull();
      return el!;
    });
    input.value = "s3cret";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    // Solid 2 commits signal writes on flush; a user can't type and submit in the same tick.
    flush();
    container.querySelector("form")!.requestSubmit();
    await vi.waitFor(() => expect($('[data-screen="auth"]')).toBeNull());
    expect(platform.tokens).toEqual(["s3cret"]);
    await vi.waitFor(() => expect($('[data-testid="session-count"]')).not.toBeNull());
  });

  test("a stored token the daemon rejects still reaches the auth screen", async () => {
    const platform = fakePlatform();
    platform.setToken!("wrong");
    const connection = fakeConnection(platform, { requireToken: "s3cret" });
    dispose = render(() => <SentinelApp platform={platform} connection={connection} views={views(4)} />, container);
    await vi.waitFor(() => expect($('[data-screen="auth"] input')).not.toBeNull());
    expect(FakeWebSocket.instances).toHaveLength(0);
  });
});

describe("<SentinelApp> when the daemon restarts", () => {
  test("follows it to its new address and token, refetches, and clears the protocol banner", async () => {
    const d = mountRestartable({ protocolVersion: 0, sessions: [session("a")] });
    await vi.waitFor(() => expect($('[data-banner="protocol"]')).not.toBeNull());
    const first = await openStream("ws://a.test/ws?token=t1");
    expect(sessionCount()).toBe("1");

    d.restart("http://b.test", "t2", { sessions: [session("a"), session("b")] });
    first.drop();
    await vi.waitFor(() => expect($('[data-banner="offline"]')?.textContent).toContain("Reconnecting…"));
    await openStream("ws://b.test/ws?token=t2");

    await vi.waitFor(() => expect(sessionCount()).toBe("2"));
    await vi.waitFor(() => expect($('[data-banner="protocol"]')).toBeNull());
    await vi.waitFor(() => expect($('[data-banner="offline"]')).toBeNull());
    expect($('[data-screen="auth"]')).toBeNull();
    expect(FakeWebSocket.instances.filter((ws) => ws.readyState !== FakeWebSocket.CLOSED)).toHaveLength(1);
  });

  test("a 401 from a rotated token re-resolves instead of asking for one", async () => {
    const d = mountRestartable({ sessions: [session("a")] });
    await openStream("ws://a.test/ws?token=t1");
    await vi.waitFor(() => expect(sessionCount()).toBe("1"));

    d.restart("http://a.test", "t2", { sessions: [session("a"), session("b")] });
    await d.connection.api.listPrs().catch(() => {});
    await openStream("ws://a.test/ws?token=t2");

    await vi.waitFor(() => expect(sessionCount()).toBe("2"));
    expect($('[data-screen="auth"]')).toBeNull();
  });

  test("offers to start a stopped daemon and reconnects once it runs", async () => {
    let starts = 0;
    let d: ReturnType<typeof mountRestartable> | undefined;
    d = mountRestartable(
      { sessions: [session("a")] },
      {
        startDaemon: async () => {
          starts++;
          d!.restart("http://b.test", "t2", { sessions: [session("a"), session("b")] });
        },
      },
    );
    const first = await openStream("ws://a.test/ws?token=t1");

    d.stop();
    first.drop();
    const banner = await vi.waitFor(() => {
      const el = $('[data-banner="offline"]');
      expect(el?.getAttribute("data-state")).toBe("daemon_down");
      return el!;
    });
    expect(banner.textContent).toContain("Daemon not running · retrying");
    const start = [...banner.querySelectorAll("button")].find((b) => b.textContent === "Start daemon");
    expect(start).toBeDefined();
    start!.click();

    await vi.waitFor(() => expect(starts).toBe(1));
    await openStream("ws://b.test/ws?token=t2");
    await vi.waitFor(() => expect(sessionCount()).toBe("2"));
    await vi.waitFor(() => expect($('[data-banner="offline"]')).toBeNull());
  });

  test("no Start button where the platform can't start the daemon", async () => {
    const d = mountRestartable({});
    const first = await openStream("ws://a.test/ws?token=t1");
    d.stop();
    first.drop();
    await vi.waitFor(() =>
      expect($('[data-banner="offline"]')?.getAttribute("data-state")).toBe("daemon_down"),
    );
    expect($('[data-banner="offline"] button')).toBeNull();
  });

  test.skipIf(!wide)("collapses and expands the sidebar via button and Cmd/Ctrl+/ and persists across restarts", async () => {
    mount({ views: 4 });
    await vi.waitFor(() => expect($('[data-nav="sidebar"]')).not.toBeNull());
    const sidebar = () => $('[data-nav="sidebar"]') as HTMLElement;
    const toggle = () => $("[data-sidebar-toggle]") as HTMLButtonElement;

    expect(sidebar().dataset.collapsed).toBe("false");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(toggle().getAttribute("aria-label")).toBe("Collapse");
    expect($('[data-nav="sidebar"] [data-sentinel-icon]')).not.toBeNull();
    expect($('[data-sidebar-divider="top"]')?.getAttribute("data-visible")).toBe("false");
    expect(toggle().querySelector('[data-phosphor-icon="caret-left"]')?.className).toContain("rotate-0");

    // Click toggle button collapses to icon rail, rotates the same arrow 180deg, and persists.
    toggle().click();
    flush();
    expect(sidebar().dataset.collapsed).toBe("true");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(toggle().getAttribute("aria-label")).toBe("Expand");
    expect($('[data-nav="sidebar"] [data-sentinel-icon]')).not.toBeNull();
    expect($('[data-sidebar-divider="top"]')?.getAttribute("data-visible")).toBe("true");
    expect(toggle().querySelector('[data-phosphor-icon="caret-left"]')?.className).toContain("rotate-180");
    expect(localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("true");

    // Collapsed nav items show a floating tooltip on hover; the logo does not.
    const prsBtn = $('[data-nav="sidebar"] [data-view="prs"]') as HTMLElement;
    prsBtn.parentElement!.dispatchEvent(new PointerEvent("pointerenter", { bubbles: true }));
    flush();
    expect(document.querySelector("[data-rail-tooltip]")?.textContent).toBe("PRs");
    prsBtn.parentElement!.dispatchEvent(new PointerEvent("pointerleave", { bubbles: true }));
    flush();
    expect(document.querySelector("[data-rail-tooltip]")).toBeNull();

    // Remounting restores the persisted collapsed state.
    dispose?.();
    mount({ views: 4 });
    await vi.waitFor(() => expect($('[data-nav="sidebar"]')).not.toBeNull());
    expect(sidebar().dataset.collapsed).toBe("true");

    // Cmd/Ctrl+/ toggles even while focused in a text input.
    const input = document.createElement("input");
    container.appendChild(input);
    input.focus();
    const apple = /Mac|iPhone|iPad|iPod/i.test(navigator.platform);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "/", metaKey: apple, ctrlKey: !apple, bubbles: true }));
    flush();
    expect(sidebar().dataset.collapsed).toBe("false");
    expect(localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("false");

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "/", metaKey: apple, ctrlKey: !apple, bubbles: true }));
    flush();
    expect(sidebar().dataset.collapsed).toBe("true");
    expect(localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("true");
  });
});
