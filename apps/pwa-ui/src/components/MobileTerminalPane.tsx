import { Show, createEffect, createSignal } from "solid-js";
import { WTerm } from "@wterm/dom";
import { GhosttyCore } from "@wterm/ghostty";
import { decodeBase64Bytes, encodeBase64Bytes, wsUrl } from "../lib/api";
import type { TerminalServerMsg } from "../lib/types";

const encoder = new TextEncoder();

const EXTRA_KEYS: Array<{ label: string; seq: string; title: string }> = [
  { label: "ESC", seq: "\x1b", title: "Escape" },
  { label: "TAB", seq: "\t", title: "Tab" },
  { label: "^C", seq: "\x03", title: "Ctrl+C (Interrupt)" },
  { label: "↑", seq: "\x1b[A", title: "Up Arrow" },
  { label: "↓", seq: "\x1b[B", title: "Down Arrow" },
  { label: "↵", seq: "\r", title: "Enter" },
];

export function MobileTerminalPane(props: {
  terminalId: string;
  onTitleChange?: (title: string) => void;
}) {
  let hostEl: HTMLDivElement | undefined;
  let activeWs: WebSocket | null = null;
  let activeTerm: WTerm | null = null;

  const [connState, setConnState] = createSignal<"connecting" | "live" | "closed">("connecting");
  const [errorMsg, setErrorMsg] = createSignal<string | null>(null);
  const [reconnectTick, setReconnectTick] = createSignal(0);

  function sendKey(seq: string) {
    if (activeWs && activeWs.readyState === WebSocket.OPEN) {
      const bytes = encoder.encode(seq);
      activeWs.send(JSON.stringify({ type: "input", data_b64: encodeBase64Bytes(bytes) }));
    }
    activeTerm?.focus();
  }

  createEffect(
    () => ({ termId: props.terminalId, tick: reconnectTick() }),
    ({ termId }) => {
      if (!termId || !hostEl) return;

      let disposed = false;
      let term: WTerm | null = null;
      let ws: WebSocket | null = null;

      setConnState("connecting");
      setErrorMsg(null);

      const container = hostEl;
      container.innerHTML = "";

      void (async () => {
        try {
          const core = await GhosttyCore.load({ scrollbackLines: 4000 });
          if (disposed) {
            core.dispose();
            return;
          }

          term = new WTerm(container, {
            core,
            autoResize: true,
            renderer: "dom",
            onData: (data) => {
              if (ws && ws.readyState === WebSocket.OPEN) {
                const bytes = encoder.encode(data);
                ws.send(JSON.stringify({ type: "input", data_b64: encodeBase64Bytes(bytes) }));
              }
            },
            onBinary: (bytes) => {
              if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: "input", data_b64: encodeBase64Bytes(bytes) }));
              }
            },
            onResize: (cols, rows) => {
              if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: "resize", cols, rows }));
              }
            },
            onTitle: (title) => {
              if (title) props.onTitleChange?.(title);
            },
          });
          activeTerm = term;

          await term.init();
          if (disposed) {
            term.destroy();
            return;
          }
          term.fit();

          const socket = new WebSocket(wsUrl(`ws/terminals/${encodeURIComponent(termId)}`));
          ws = socket;
          activeWs = socket;

          socket.onopen = () => {
            if (disposed) return;
            setConnState("live");
            if (term) {
              socket.send(
                JSON.stringify({
                  type: "resize",
                  cols: term.cols,
                  rows: term.rows,
                }),
              );
            }
          };

          socket.onmessage = (ev) => {
            if (disposed || !term || typeof ev.data !== "string") return;
            const msg = JSON.parse(ev.data) as TerminalServerMsg;
            if (msg.type === "snapshot") {
              const bytes = decodeBase64Bytes(msg.data_b64);
              if (bytes.length > 0) {
                term.write(bytes);
              }
              if (msg.title) props.onTitleChange?.(msg.title);
            } else if (msg.type === "output") {
              const bytes = decodeBase64Bytes(msg.data_b64);
              term.write(bytes);
            } else if (msg.type === "title") {
              props.onTitleChange?.(msg.title);
            } else if (msg.type === "exited") {
              term.write(
                `\r\n\x1b[90m[process exited with code ${msg.exit_code ?? "unknown"}]\x1b[0m\r\n`,
              );
            }
          };

          socket.onerror = () => {
            if (!disposed) setErrorMsg("Terminal stream error");
          };

          socket.onclose = () => {
            if (!disposed) setConnState("closed");
          };
        } catch (err) {
          if (!disposed) {
            setErrorMsg(err instanceof Error ? err.message : String(err));
            setConnState("closed");
          }
        }
      })();

      return () => {
        disposed = true;
        activeWs = null;
        activeTerm = null;
        if (ws) {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onclose = null;
          ws.onerror = null;
          ws.close();
        }
        if (term) {
          term.destroy();
        }
      };
    },
  );

  return (
    <div class="flex h-full min-h-0 w-full flex-col bg-[#0c0d10]">
      <div class="flex items-center justify-between border-b border-border/70 bg-card/85 px-3 py-1.5 text-[11px] text-muted-foreground shrink-0">
        <span class="font-mono truncate">pty · {props.terminalId.slice(0, 8)}</span>
        <div class="flex items-center gap-2 shrink-0">
          <span
            class={
              connState() === "live"
                ? "text-emerald-400"
                : connState() === "connecting"
                  ? "text-amber-400"
                  : "text-red-400"
            }
          >
            {connState()}
          </span>
          <Show when={connState() === "closed"}>
            <button
              type="button"
              onClick={() => setReconnectTick((t) => t + 1)}
              class="rounded border border-border bg-secondary px-2 py-0.5 text-[11px] text-foreground active:bg-accent"
            >
              Reconnect
            </button>
          </Show>
        </div>
      </div>

      <Show when={errorMsg()}>
        {(msg) => (
          <div class="border-b border-red-500/30 bg-red-500/10 px-3 py-1.5 text-xs text-red-300 shrink-0">
            {msg()}
          </div>
        )}
      </Show>

      <div
        ref={hostEl}
        onClick={() => activeTerm?.focus()}
        class="sentinel-term-host flex-1 min-h-0 p-1.5"
      />

      {/* Compact mobile touch extra-keys toolbar right above keyboard */}
      <div class="flex items-center gap-1.5 border-t border-border bg-card px-2 pt-1.5 safe-bottom-composer shrink-0">
        {EXTRA_KEYS.map((k) => (
          <button
            type="button"
            title={k.title}
            onPointerDown={(e) => {
              e.preventDefault();
              sendKey(k.seq);
            }}
            class="flex-1 min-h-9 rounded-md border border-border bg-secondary font-mono text-xs font-semibold text-foreground active:bg-accent select-none touch-manipulation"
          >
            {k.label}
          </button>
        ))}
      </div>
    </div>
  );
}
