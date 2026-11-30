import { createSignal } from "solid-js";
import { backoffDelay } from "./backoff";
import { DaemonError, isUnauthorized, isUnreachable } from "./client";
import type { DaemonConnection } from "./connection";

/** `daemon_down`: the platform knows of no local daemon, or nothing answers at its address. */
export type DaemonLinkState = "connected" | "reconnecting" | "daemon_down";

export interface LocalRecoveryHandlers {
  /** The local daemon answered (maybe at a new address): reopen the stream and refetch. */
  onReconnected(): void;
  /** It still answers 401 with what the platform resolved just now. */
  onUnauthorized(): void;
  onDown(error: string): void;
}

type Outcome = { kind: "ok" } | { kind: "unauthorized" } | { kind: "down"; error: string };

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Finds the local daemon again after the connection to it broke. A restarted daemon listens on a
 * new port with a new token, so each attempt asks the platform for the address before probing
 * `/api/status`. This is the only retry loop for the local daemon; its event stream doesn't
 * retry on its own.
 */
export function createLocalRecovery(conn: DaemonConnection, handlers: LocalRecoveryHandlers) {
  const [state, setStateSignal] = createSignal<DaemonLinkState>("connected");
  // Plain copy: Solid 2 reads see a write only after the next flush.
  let current: DaemonLinkState = "connected";
  const setState = (next: DaemonLinkState) => {
    current = next;
    setStateSignal(next);
  };

  let recovering = false;
  let inFlight = false;
  // Counts attempts since the event stream last opened, so a daemon that answers HTTP but drops
  // the socket every time still backs off.
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  async function probe(): Promise<Outcome> {
    try {
      await conn.resolveLocal();
    } catch (err) {
      return { kind: "down", error: message(err) };
    }
    try {
      await conn.localApi.status();
      return { kind: "ok" };
    } catch (err) {
      if (isUnauthorized(err)) return { kind: "unauthorized" };
      // A proxy in front of the PWA answers 5xx while the daemon behind it is down.
      if (isUnreachable(err) || (err instanceof DaemonError && err.status >= 500)) {
        return { kind: "down", error: message(err) };
      }
      return { kind: "ok" };
    }
  }

  async function run(): Promise<void> {
    timer = null;
    if (!recovering || inFlight || disposed) return;
    inFlight = true;
    const outcome = await probe();
    inFlight = false;
    if (!recovering || disposed) return;
    switch (outcome.kind) {
      case "ok":
        // Recovering ends when the new stream opens (`connected`), not here.
        if (current === "daemon_down") setState("reconnecting");
        handlers.onReconnected();
        return;
      case "unauthorized":
        stop();
        handlers.onUnauthorized();
        return;
      case "down":
        setState("daemon_down");
        handlers.onDown(outcome.error);
        schedule();
        return;
    }
  }

  function schedule(): void {
    if (timer !== null || inFlight || disposed) return;
    const delay = attempt === 0 ? 0 : backoffDelay(attempt - 1);
    attempt++;
    timer = setTimeout(() => void run(), delay);
  }

  function stop(): void {
    recovering = false;
    attempt = 0;
    clearTimer();
    setState("connected");
  }

  return {
    state,
    recovering: () => recovering,
    /** The first resolve at startup; the UI shows no banner for it. */
    start(): void {
      recovering = true;
      schedule();
    },
    /**
     * The connection to the local daemon broke (stream closed, request failed). `now` skips the
     * pending backoff, e.g. when the page becomes visible again.
     */
    recover(now = false): void {
      if (disposed || !conn.isLocal()) return;
      recovering = true;
      if (current === "connected") setState("reconnecting");
      if (now) clearTimer();
      if (inFlight) return;
      if (now) timer = setTimeout(() => void run(), 0);
      else schedule();
    },
    /** The event stream opened, or the active host is no longer the local daemon. */
    stop,
    dispose(): void {
      disposed = true;
      clearTimer();
    },
  };
}

export type LocalRecovery = ReturnType<typeof createLocalRecovery>;
