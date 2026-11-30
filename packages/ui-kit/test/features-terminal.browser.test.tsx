import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { flush } from "solid-js";
import type { TerminalSummary } from "../src/daemon/generated/protocol";
import {
  TerminalDrawerProvider,
  useTerminalDrawer,
  type TerminalDrawerController,
} from "../src/features/terminal/controller";
import { TerminalEngineContext } from "../src/features/terminal/engine";
import { TerminalDrawer } from "../src/features/terminal/TerminalDrawer";
import { TerminalView } from "../src/features/terminal/TerminalView";
import { FakeWebSocket } from "./fake-daemon";
import { terminal } from "./fixtures";
import {
  $,
  $$,
  TOKEN,
  b64,
  buttonByText,
  fakeEngines,
  installSockets,
  mountWithDaemon,
  tap,
  terminalSocket,
  type Harness,
  type RecordedRequest,
} from "./helpers-diff-terminal";

const wide = window.innerWidth >= 1024;

let harness: Harness | undefined;

beforeEach(installSockets);

afterEach(() => {
  harness?.dispose();
  harness = undefined;
  vi.unstubAllGlobals();
  history.replaceState(null, "", location.pathname + location.search);
});

describe("TerminalView", () => {
  test("attaches to the terminal socket with the token and writes decoded output", async () => {
    const { factory, engines } = fakeEngines();
    harness = mountWithDaemon(() => <TerminalView terminalId="t1" engine={factory} />);
    const ws = await terminalSocket("t1");
    const url = new URL(ws.url);
    expect(url.protocol).toBe("ws:");
    expect(url.host).toBe("daemon.test");
    expect(url.pathname).toBe("/ws/terminals/t1");
    expect(url.searchParams.get("token")).toBe(TOKEN);

    ws.open();
    flush();
    expect($('[data-terminal-view="t1"]')!.dataset.conn).toBe("live");
    expect(ws.sent).toContainEqual({ type: "resize", cols: 80, rows: 24 });

    ws.receive({ type: "snapshot", data_b64: b64("$ "), plain_preview: "$ ", cols: 80, rows: 24, title: "zsh" });
    ws.receive({ type: "output", data_b64: b64("héllo\r\n") });
    ws.receive({ type: "exited", exit_code: 0 });
    const engine = engines[0]!;
    expect(engine.writes[0]).toBe("$ ");
    expect(engine.writes[1]).toBe(new TextDecoder().decode(Uint8Array.from(atob(b64("héllo\r\n")), (c) => c.charCodeAt(0))));
    expect(engine.writes[2]).toContain("process exited with code 0");
  });

  test("sends typed input and resizes as base64 messages", async () => {
    const { factory, engines } = fakeEngines();
    harness = mountWithDaemon(() => <TerminalView terminalId="t1" engine={factory} />);
    const ws = await terminalSocket("t1");
    ws.open();
    const engine = engines[0]!;

    engine.handlers.onData("ls -la\r");
    engine.handlers.onBinary(new Uint8Array([0x1b, 0x5b, 0x41]));
    engine.handlers.onResize(120, 40);
    engine.handlers.onResize(0, 0);
    expect(ws.sent).toContainEqual({ type: "input", data_b64: b64("ls -la\r") });
    expect(ws.sent).toContainEqual({ type: "input", data_b64: b64("\x1b[A") });
    expect(ws.sent).toContainEqual({ type: "resize", cols: 120, rows: 40 });
    expect(ws.sent).not.toContainEqual({ type: "resize", cols: 0, rows: 0 });
  });

  test("reconnects after the stream closes", async () => {
    const { factory, engines } = fakeEngines();
    harness = mountWithDaemon(() => <TerminalView terminalId="t1" engine={factory} />);
    const ws = await terminalSocket("t1");
    ws.open();
    ws.drop();
    flush();
    tap($("[data-terminal-reconnect]"));
    await vi.waitFor(() => expect(engines).toHaveLength(2));
    expect(engines[0]!.destroyed).toBe(true);
    await vi.waitFor(() =>
      expect(FakeWebSocket.instances.filter((w) => w.url.includes("/ws/terminals/t1"))).toHaveLength(2),
    );
  });

  test("the extra keys follow the width and send their sequences", async () => {
    const { factory } = fakeEngines();
    harness = mountWithDaemon(() => <TerminalView terminalId="t1" engine={factory} />);
    const ws = await terminalSocket("t1");
    ws.open();
    flush();
    if (wide) {
      expect($("[data-terminal-keys]")).toBeNull();
      return;
    }
    $('[data-terminal-key="^C"]')!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    expect(ws.sent).toContainEqual({ type: "input", data_b64: b64("\x03") });
  });
});

describe("TerminalDrawer", () => {
  let terminals: TerminalSummary[];
  let controller!: TerminalDrawerController;

  function Capture() {
    controller = useTerminalDrawer();
    return <p data-testid="main">main view</p>;
  }

  function mountDrawer() {
    const { factory } = fakeEngines();
    const handle = (req: RecordedRequest) => {
      if (req.path === "/api/terminals" && req.method === "GET") return terminals;
      if (req.path === "/api/terminals" && req.method === "POST") {
        const created = terminal("t9", { cwd: (req.body as { cwd: string }).cwd, title: "new shell" });
        terminals = [...terminals, created];
        return created;
      }
      if (req.method === "DELETE") return { removed: true };
      return undefined;
    };
    harness = mountWithDaemon(
      () => (
        <TerminalEngineContext value={factory}>
          <TerminalDrawerProvider>
            <TerminalDrawer>
              <Capture />
            </TerminalDrawer>
          </TerminalDrawerProvider>
        </TerminalEngineContext>
      ),
      { handle },
    );
  }

  beforeEach(() => {
    terminals = [terminal("t1", { title: "one" }), terminal("t2", { title: "two" })];
  });

  async function ready() {
    await vi.waitFor(() => expect($('[data-testid="main"]')).not.toBeNull());
    // The store's first snapshot brings the terminals in.
    await vi.waitFor(() => expect(controller.terminals()).toHaveLength(2));
  }

  test.skipIf(!wide)("wide screens get a bottom drawer with a tab per terminal", async () => {
    mountDrawer();
    await ready();
    expect($('[data-terminal-layout="drawer"]')).not.toBeNull();
    expect($("[data-terminal-drawer]")).toBeNull();

    controller.show("t2");
    flush();
    expect($("[data-terminal-drawer]")).not.toBeNull();
    expect($('[data-testid="main"]')).not.toBeNull();
    expect($$("[data-terminal-tab]").map((t) => t.dataset.terminalTab)).toEqual(["t1", "t2"]);
    expect($('[data-terminal-tab="t2"]')!.getAttribute("aria-selected")).toBe("true");
    await terminalSocket("t2");

    tap($('[data-terminal-tab="t1"]'));
    expect($('[data-terminal-view="t1"]')).not.toBeNull();
    await terminalSocket("t1");

    tap(buttonByText("Hide"));
    expect($("[data-terminal-drawer]")).toBeNull();
    controller.toggle();
    flush();
    expect($("[data-terminal-drawer]")).not.toBeNull();
  });

  test.skipIf(wide)("narrow screens push a full-screen terminal that back closes", async () => {
    mountDrawer();
    await ready();
    expect($('[data-terminal-layout="fullscreen"]')).not.toBeNull();

    controller.show("t1");
    flush();
    // The terminal emulator is a lazily loaded chunk.
    await vi.waitFor(() => expect($('[data-terminal-fullscreen] [data-terminal-view="t1"]')).not.toBeNull());
    expect(history.state?.sentinelNav).toBe("terminal");
    expect($$("[data-terminal-tab]")).toHaveLength(2);

    tap($("[data-terminal-back]"));
    expect($("[data-terminal-fullscreen]")).toBeNull();
    await vi.waitFor(() => expect(history.state?.sentinelNav).not.toBe("terminal"));
  });

  test.skipIf(wide)("the system back gesture closes the full-screen terminal", async () => {
    mountDrawer();
    await ready();
    controller.show("t1");
    flush();
    expect(history.state?.sentinelNav).toBe("terminal");
    history.back();
    await vi.waitFor(() => expect($("[data-terminal-fullscreen]")).toBeNull());
    expect(controller.isOpen()).toBe(false);
  });

  test("spawning starts a shell, adds it to the store and shows it", async () => {
    mountDrawer();
    await ready();
    const created = await controller.spawn({ cwd: "/work/repo" });
    flush();
    expect(created?.id).toBe("t9");
    const post = harness!.requests.find((r) => r.method === "POST" && r.path === "/api/terminals");
    expect(post?.body).toMatchObject({ cwd: "/work/repo" });
    expect(controller.isOpen()).toBe(true);
    expect(controller.activeId()).toBe("t9");
    await terminalSocket("t9");
  });

  test("killing a terminal calls the daemon", async () => {
    mountDrawer();
    await ready();
    controller.show("t1");
    flush();
    tap(wide ? $('[data-terminal-close="t1"]') : buttonByText("Kill"));
    await vi.waitFor(() =>
      expect(harness!.requests.some((r) => r.method === "DELETE" && r.path === "/api/terminals/t1")).toBe(true),
    );
  });
});
