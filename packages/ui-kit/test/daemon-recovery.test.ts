import { describe, expect, test } from "vitest";
import { flush } from "solid-js";
import { createDaemonConnection } from "../src/daemon/connection";
import { createLocalRecovery } from "../src/daemon/recovery";
import type { DaemonTarget } from "../src/daemon/client";
import { fakeDaemonFetch, type FakeDaemonOptions } from "./fake-daemon";

async function until(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A local daemon the test can stop and start (with another token). */
function setup(options: FakeDaemonOptions = {}) {
  let target: DaemonTarget | null = { baseUrl: "http://daemon.test", token: null };
  let resolves = 0;
  const conn = createDaemonConnection({
    basePath: "",
    localDaemon: async () => {
      resolves++;
      if (!target) throw new Error("The Sentinel daemon is not running.");
      return target;
    },
    fetch: fakeDaemonFetch(options),
  });
  const events: string[] = [];
  const recovery = createLocalRecovery(conn, {
    onReconnected: () => events.push("reconnected"),
    onUnauthorized: () => events.push("unauthorized"),
    onDown: (error) => events.push(`down: ${error}`),
  });
  return {
    conn,
    recovery,
    events,
    resolves: () => resolves,
    stopDaemon: () => void (target = null),
    startDaemon: (t: DaemonTarget) => void (target = t),
    state: () => {
      flush();
      return recovery.state();
    },
  };
}

describe("local daemon recovery", () => {
  test("reports the daemon down while the platform knows of none, and reconnects once it is back", async () => {
    const t = setup();
    t.stopDaemon();
    t.recovery.recover();
    await until(() => t.events.length === 1);
    expect(t.events).toEqual(["down: The Sentinel daemon is not running."]);
    expect(t.state()).toBe("daemon_down");

    t.startDaemon({ baseUrl: "http://daemon.test", token: null });
    t.recovery.recover(true);
    await until(() => t.events.length === 2);
    expect(t.events[1]).toBe("reconnected");
    expect(t.state()).toBe("reconnecting");
    expect(t.recovery.recovering()).toBe(true);

    t.recovery.stop();
    expect(t.state()).toBe("connected");
    expect(t.recovery.recovering()).toBe(false);
    t.recovery.dispose();
  });

  test("asks for a token only when the freshly resolved one is rejected too", async () => {
    const t = setup({ requireToken: "good" });
    t.recovery.recover();
    await until(() => t.events.length === 1);
    expect(t.events).toEqual(["unauthorized"]);
    expect(t.recovery.recovering()).toBe(false);
    expect(t.state()).toBe("connected");

    t.startDaemon({ baseUrl: "http://daemon.test", token: "good" });
    t.recovery.recover();
    await until(() => t.events.length === 2);
    expect(t.events[1]).toBe("reconnected");
    t.recovery.dispose();
  });

  test("failures while an attempt is in flight don't start another loop", async () => {
    const t = setup();
    t.stopDaemon();
    for (let i = 0; i < 5; i++) t.recovery.recover();
    await until(() => t.events.length === 1);
    expect(t.resolves()).toBe(1);
    // The next attempt waits for the first backoff step (1s).
    await new Promise((r) => setTimeout(r, 100));
    expect(t.resolves()).toBe(1);
    t.recovery.dispose();
  });

  test("ignores failures while a remote host is active", async () => {
    const t = setup();
    t.conn.setActiveHost({ id: "r1", name: "Remote", baseUrl: "http://remote.test", token: null });
    t.recovery.recover();
    await new Promise((r) => setTimeout(r, 20));
    expect(t.resolves()).toBe(0);
    expect(t.state()).toBe("connected");
    t.recovery.dispose();
  });
});
