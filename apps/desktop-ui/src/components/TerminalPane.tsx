import { createEffect, createSignal } from "solid-js";
import { WTerm } from "@wterm/dom";
import { GhosttyCore } from "@wterm/ghostty";
import type { TerminalServerMsg } from "@sentinel/ui-kit/daemon";
import { activeClient } from "../lib/api";
import { decodeBase64Bytes, encodeBase64Bytes } from "@sentinel/ui-kit/lib";

const encoder = new TextEncoder();

export function TerminalPane(props: {
  terminalId: string;
  onTitleChange?: (title: string) => void;
}) {
  let hostEl: HTMLDivElement | undefined;
  const [connState, setConnState] = createSignal<"connecting" | "live" | "closed">("connecting");
  const [errorMsg, setErrorMsg] = createSignal<string | null>(null);

  createEffect(
    () => props.terminalId,
    (termId) => {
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
          const core = await GhosttyCore.load({ scrollbackLines: 5000 });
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

          await term.init();
          if (disposed) {
            term.destroy();
            return;
          }
          term.fit();

          const socket = new WebSocket(
            activeClient.wsUrl("/ws/terminals/{id}", { params: { id: termId } }),
          );
          ws = socket;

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
              term.focus();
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
            if (!disposed) setErrorMsg("WebSocket error on terminal stream");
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
    <div class="relative flex h-full w-full flex-col bg-[#0c0d10]">
      <div class="flex items-center justify-between border-b border-border/70 bg-card/80 px-3 py-1 text-[11px] text-muted-foreground">
        <span class="font-mono">
          libghostty-vt (daemon headless + @wterm/ghostty WASM) · {props.terminalId.slice(0, 8)}
        </span>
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
      </div>
      {errorMsg() && (
        <div class="border-b border-red-500/30 bg-red-500/10 px-3 py-1 text-xs text-red-300">
          {errorMsg()}
        </div>
      )}
      <div ref={hostEl} class="sentinel-term-host flex-1 p-1.5" />
    </div>
  );
}
