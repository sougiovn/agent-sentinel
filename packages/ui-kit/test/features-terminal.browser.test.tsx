import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { flush } from "solid-js";
import type { TerminalSummary } from "../src/daemon/generated/protocol";
import {
  TerminalControllerProvider,
  useTerminalController,
  type TerminalController,
} from "../src/features/terminal/controller";
import { TerminalEngineContext } from "../src/features/terminal/engine";
import { TerminalsView, filterTerminals, terminalLabel } from "../src/features/terminal/TerminalsView";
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

describe("filterTerminals", () => {
  test("matches by title, cwd, id, and linked session title", () => {
    const list = [
      terminal("t1", { title: "zsh", cwd: "/work/api", session_id: "s1" }),
      terminal("t2", { title: "", cwd: "/work/web", running: false, exit_code: 0 }),
    ];
    const sessions = new Map([["s1", "Fix auth"]]);
    expect(terminalLabel(list[0]!)).toBe("zsh");
    expect(terminalLabel(list[1]!)).toBe("t2");
    expect(filterTerminals(list, "", sessions)).toHaveLength(2);
    expect(filterTerminals(list, "api", sessions).map((t) => t.id)).toEqual(["t1"]);
    expect(filterTerminals(list, "fix auth", sessions).map((t) => t.id)).toEqual(["t1"]);
    expect(filterTerminals(list, "t2", sessions).map((t) => t.id)).toEqual(["t2"]);
    expect(filterTerminals(list, "missing", sessions)).toEqual([]);
  });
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

describe("TerminalsView", () => {
  let terminals: TerminalSummary[];
  let controller!: TerminalController;

  function Capture() {
    controller = useTerminalController();
    return <TerminalsView />;
  }

  function mountTerminals() {
    const { factory } = fakeEngines();
    const handle = (req: RecordedRequest) => {
      if (req.path === "/api/terminals" && req.method === "GET") return terminals;
      if (req.path === "/api/terminals" && req.method === "POST") {
        const created = terminal("t9", { cwd: (req.body as { cwd: string }).cwd, title: "new shell" });
        terminals = [created, ...terminals];
        return created;
      }
      if (req.method === "DELETE") {
        const id = req.path.split("/").pop();
        terminals = terminals.filter((t) => t.id !== id);
        return { removed: true };
      }
      return undefined;
    };
    harness = mountWithDaemon(
      () => (
        <TerminalEngineContext value={factory}>
          <TerminalControllerProvider>
            <Capture />
          </TerminalControllerProvider>
        </TerminalEngineContext>
      ),
      { handle },
    );
  }

  beforeEach(() => {
    terminals = [
      terminal("t1", { title: "one", cwd: "/work/one" }),
      terminal("t2", { title: "two", cwd: "/work/two" }),
    ];
  });

  async function ready(expected = 2) {
    await vi.waitFor(() => expect($('[data-view-root="terminals"]')).not.toBeNull());
    await vi.waitFor(() => expect(controller.terminals()).toHaveLength(expected));
  }

  test.skipIf(!wide)("wide screens show list and terminal side by side, auto-selecting the first", async () => {
    mountTerminals();
    await ready();
    expect($$("[data-terminal-id]").map((el) => el.dataset.terminalId)).toEqual(["t1", "t2"]);
    await vi.waitFor(() => expect($('[data-terminal-view="t1"]')).not.toBeNull());
    await terminalSocket("t1");
    expect(location.hash).toBe("#/terminals/t1");

    tap($('[data-terminal-id="t2"]'));
    await vi.waitFor(() => expect($('[data-terminal-view="t2"]')).not.toBeNull());
    await terminalSocket("t2");
    expect(location.hash).toBe("#/terminals/t2");
  });

  test.skipIf(wide)("narrow screens list terminals and push the selected terminal full screen with back", async () => {
    mountTerminals();
    await ready();
    expect($("[data-terminal-detail]")).toBeNull();
    expect($$("[data-terminal-id]").map((el) => el.dataset.terminalId)).toEqual(["t1", "t2"]);

    tap($('[data-terminal-id="t1"]'));
    await vi.waitFor(() => expect($('[data-terminal-detail="t1"] [data-terminal-view="t1"]')).not.toBeNull());
    expect(location.hash).toBe("#/terminals/t1");
    expect(history.state?.leashNav).toBe("leash-terminals");

    tap($("[data-terminal-back]"));
    await vi.waitFor(() => expect($("[data-terminal-detail]")).toBeNull());
    expect(location.hash).toBe("#/terminals");
  });

  test.skipIf(wide)("the system back gesture closes the pushed terminal on narrow screens", async () => {
    mountTerminals();
    await ready();
    tap($('[data-terminal-id="t1"]'));
    await vi.waitFor(() => expect($('[data-terminal-detail="t1"]')).not.toBeNull());
    history.back();
    await vi.waitFor(() => expect($("[data-terminal-detail]")).toBeNull());
    expect(controller.selectedId()).toBeNull();
  });

  test("spawning from + Shell always starts in $HOME (~), even when another terminal is active", async () => {
    mountTerminals();
    await ready();
    if (wide) {
      await vi.waitFor(() => expect($('[data-terminal-view="t1"]')).not.toBeNull());
    }
    tap(buttonByText("Shell"));
    await vi.waitFor(() => expect($('[data-terminal-view="t9"]')).not.toBeNull());
    const post = harness!.requests.find((r) => r.method === "POST" && r.path === "/api/terminals");
    expect(post?.body).toEqual({ cwd: "~" });
    expect(controller.selectedId()).toBe("t9");
    await terminalSocket("t9");
  });

  test("spawning with an explicit cwd passes it through", async () => {
    mountTerminals();
    await ready();
    const created = await controller.spawn({ cwd: "/work/repo" });
    flush();
    expect(created?.id).toBe("t9");
    const post = harness!.requests.find((r) => r.method === "POST" && r.path === "/api/terminals");
    expect(post?.body).toMatchObject({ cwd: "/work/repo" });
    expect(controller.selectedId()).toBe("t9");
    await vi.waitFor(() => expect($('[data-terminal-view="t9"]')).not.toBeNull());
    await terminalSocket("t9");
  });

  test("empty state spawns a new shell", async () => {
    terminals = [];
    mountTerminals();
    await ready(0);
    if (wide) {
      tap($("[data-terminal-empty] button"));
    } else {
      tap(buttonByText("Shell"));
    }
    await vi.waitFor(() => expect($('[data-terminal-view="t9"]')).not.toBeNull());
    const post = harness!.requests.find((r) => r.method === "POST" && r.path === "/api/terminals");
    expect(post?.body).toMatchObject({ cwd: "~" });
  });

  test("killing a terminal calls the daemon and removes it", async () => {
    mountTerminals();
    await ready();
    if (wide) {
      await vi.waitFor(() => expect($('[data-terminal-view="t1"]')).not.toBeNull());
      tap($('[data-terminal-close="t1"]'));
    } else {
      tap($('[data-terminal-id="t1"]'));
      await vi.waitFor(() => expect($('[data-terminal-detail="t1"]')).not.toBeNull());
      tap(buttonByText("Kill"));
    }
    await vi.waitFor(() =>
      expect(harness!.requests.some((r) => r.method === "DELETE" && r.path === "/api/terminals/t1")).toBe(true),
    );
    await vi.waitFor(() => expect($('[data-terminal-id="t1"]')).toBeNull());
  });
});
