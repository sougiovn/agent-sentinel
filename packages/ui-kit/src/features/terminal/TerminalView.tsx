import { For, Show, createEffect, createSignal } from "solid-js";
import { useDaemon } from "../../daemon/context";
import type { TerminalClientMsg, TerminalServerMsg } from "../../daemon/generated/protocol";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { decodeBase64Bytes, encodeBase64Bytes } from "../../lib/bytes";
import { useTerminalEngine, type TerminalEngine, type TerminalEngineFactory } from "./engine";

export type TerminalConnState = "connecting" | "live" | "closed";

export interface TerminalViewProps {
  terminalId: string;
  hostId?: string;
  onTitleChange?: (title: string) => void;
  /** Overrides the emulator from `TerminalEngineContext`. */
  engine?: TerminalEngineFactory;
  /** Esc/Tab/^C/arrows above the on-screen keyboard; defaults to narrow or touch screens. */
  extraKeys?: boolean;
  /** The id and connection state bar; on by default. */
  statusBar?: boolean;
}

const encoder = new TextEncoder();

export const TERMINAL_EXTRA_KEYS: ReadonlyArray<{ label: string; seq: string; title: string }> = [
  { label: "ESC", seq: "\x1b", title: "Escape" },
  { label: "TAB", seq: "\t", title: "Tab" },
  { label: "^C", seq: "\x03", title: "Ctrl+C (Interrupt)" },
  { label: "↑", seq: "\x1b[A", title: "Up Arrow" },
  { label: "↓", seq: "\x1b[B", title: "Down Arrow" },
  { label: "↵", seq: "\r", title: "Enter" },
];

/**
 * One PTY, attached over `/ws/terminals/{id}`: the snapshot on connect, then output, input and
 * resizes, all as base64 bytes.
 */
export function TerminalView(props: TerminalViewProps) {
  const daemon = useDaemon();
  const bp = useBreakpoint();
  const coarse = useMediaQuery("(pointer: coarse)");
  const contextEngine = useTerminalEngine();

  let hostEl: HTMLDivElement | undefined;
  let ws: WebSocket | null = null;
  let term: TerminalEngine | null = null;

  const [conn, setConn] = createSignal<TerminalConnState>("connecting");
  const [error, setError] = createSignal<string | null>(null);
  const [reconnectTick, setReconnectTick] = createSignal(0);

  const showExtraKeys = () => props.extraKeys ?? (!bp.isWide() || coarse());

  const send = (socket: WebSocket | null, msg: TerminalClientMsg) => {
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
  };
  const sendBytes = (socket: WebSocket | null, bytes: Uint8Array) =>
    send(socket, { type: "input", data_b64: encodeBase64Bytes(bytes) });

  // A hidden pane (the chat keeps its terminal mounted under other segments) measures as 0x0;
  // passing that on would squash the PTY for every other client.
  const sendResize = (socket: WebSocket | null, cols: number, rows: number) => {
    if (cols < 2 || rows < 2 || !hostEl || hostEl.getClientRects().length === 0) return;
    send(socket, { type: "resize", cols, rows });
  };

  function sendKey(seq: string) {
    sendBytes(ws, encoder.encode(seq));
    term?.focus();
  }

  createEffect(
    () => ({ id: props.terminalId, hostId: props.hostId, tick: reconnectTick() }),
    ({ id, hostId }) => {
      const host = hostEl;
      if (!id || !host) return;
      let disposed = false;
      let socket: WebSocket | null = null;
      let engine: TerminalEngine | null = null;
      setConn("connecting");
      setError(null);
      host.replaceChildren();

      const factory = props.engine ?? contextEngine;
      void (async () => {
        try {
          const created = await factory(host, {
            onData: (data) => sendBytes(socket, encoder.encode(data)),
            onBinary: (bytes) => sendBytes(socket, bytes),
            onResize: (cols, rows) => sendResize(socket, cols, rows),
            onTitle: (title) => props.onTitleChange?.(title),
          });
          if (disposed) {
            created.destroy();
            return;
          }
          engine = term = created;

          socket = new WebSocket(daemon.clientFor(hostId).wsUrl("/ws/terminals/{id}", { params: { id } }));
          ws = socket;
          const s = socket;
          s.onopen = () => {
            if (disposed) return;
            setConn("live");
            sendResize(s, created.cols, created.rows);
            // Focusing on a phone would pop the keyboard over the output the user came to read.
            if (bp.isWide() && !coarse()) created.focus();
          };
          s.onmessage = (ev) => {
            if (disposed || typeof ev.data !== "string") return;
            const msg = JSON.parse(ev.data) as TerminalServerMsg;
            switch (msg.type) {
              case "snapshot": {
                const bytes = decodeBase64Bytes(msg.data_b64);
                if (bytes.length > 0) created.write(bytes);
                if (msg.title) props.onTitleChange?.(msg.title);
                break;
              }
              case "output":
                created.write(decodeBase64Bytes(msg.data_b64));
                break;
              case "title":
                props.onTitleChange?.(msg.title);
                break;
              case "exited":
                created.write(`\r\n\x1b[90m[process exited with code ${msg.exit_code ?? "unknown"}]\x1b[0m\r\n`);
                break;
            }
          };
          s.onerror = () => {
            if (!disposed) setError("Terminal stream error");
          };
          s.onclose = () => {
            if (!disposed) setConn("closed");
          };
        } catch (err) {
          if (disposed) return;
          setError(err instanceof Error ? err.message : String(err));
          setConn("closed");
        }
      })();

      return () => {
        disposed = true;
        if (socket) {
          socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
          socket.close();
        }
        if (ws === socket) ws = null;
        engine?.destroy();
        if (term === engine) term = null;
      };
    },
  );

  return (
    <div data-terminal-view={props.terminalId} data-conn={conn()} class="relative flex h-full min-h-0 w-full flex-col bg-[var(--surface-terminal)]">
      <Show when={props.statusBar !== false}>
        <div class="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-card/85 px-3 py-1 text-[11px] text-muted-foreground">
          <span class="truncate font-mono">pty · {props.terminalId.slice(0, 8)}</span>
          <div class="flex shrink-0 items-center gap-2">
            <span class={conn() === "live" ? "text-status-running" : conn() === "connecting" ? "text-status-waiting" : "text-status-error"}>{conn()}</span>
            <Show when={conn() === "closed"}>
              <button
                type="button"
                data-terminal-reconnect=""
                onClick={() => setReconnectTick((t) => t + 1)}
                class="cursor-pointer touch-manipulation rounded border border-border bg-secondary px-2 py-0.5 text-[11px] text-foreground hover:bg-accent active:bg-accent"
              >
                Reconnect
              </button>
            </Show>
          </div>
        </div>
      </Show>
      <Show when={error()}>
        {(msg) => <div class="shrink-0 border-b border-status-error/35 bg-status-error/10 px-3 py-1 text-xs text-status-error">{msg()}</div>}
      </Show>
      <div ref={hostEl} data-terminal-host="" onClick={() => term?.focus()} class="leash-term-host min-h-0 flex-1 p-1.5" />
      <Show when={showExtraKeys()}>
        <div data-terminal-keys="" class="safe-bottom-composer flex shrink-0 items-center gap-1.5 border-t border-border bg-card px-2 pt-1.5">
          <For each={TERMINAL_EXTRA_KEYS}>
            {(k) => (
              <button
                type="button"
                title={k.title}
                data-terminal-key={k.label}
                // pointerdown + preventDefault keeps focus (and the iOS keyboard) in the terminal.
                onPointerDown={(e) => {
                  e.preventDefault();
                  sendKey(k.seq);
                }}
                class="min-h-9 flex-1 cursor-pointer touch-manipulation select-none rounded-md border border-border bg-secondary font-mono text-xs font-semibold text-foreground active:bg-accent"
              >
                {k.label}
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
