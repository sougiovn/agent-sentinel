import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { SentinelApp, type ShellView } from "../src/app/SentinelApp";
import { useSessions } from "../src/daemon/context";
import { FakeWebSocket, fakeConnection, fakePlatform, type FakeDaemonOptions } from "./fake-daemon";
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

function mount(options: FakeDaemonOptions & { views?: number } = {}) {
  const platform = fakePlatform();
  const connection = fakeConnection(platform, options);
  dispose = render(
    () => <SentinelApp platform={platform} connection={connection} views={views(options.views ?? 4)} />,
    container,
  );
  return { platform, connection };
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
});
