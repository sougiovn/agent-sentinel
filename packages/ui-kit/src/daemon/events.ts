import type { DaemonClient } from "./client";
import type { DaemonEvent } from "./generated/protocol";

export interface EventStreamHandlers {
  onEvent: (event: DaemonEvent) => void;
  /** Fires on every (re)connect, so callers can refetch what they may have missed. */
  onOpen?: () => void;
  onConnectionChange?: (connected: boolean) => void;
}

export interface EventStream {
  /** Reconnect now if the socket is down (e.g. the app returned to the foreground). */
  reconnect(): void;
  close(): void;
}

/** The daemon's `/ws` event stream, reconnecting after `retryMs` whenever it drops. */
export function openEventStream(
  client: DaemonClient,
  handlers: EventStreamHandlers,
  retryMs = 1800,
): EventStream {
  let closed = false;
  let ws: WebSocket | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    if (closed) return;
    if (retry !== null) {
      clearTimeout(retry);
      retry = null;
    }
    const socket = new WebSocket(client.wsUrl("/ws"));
    ws = socket;
    socket.onopen = () => {
      if (closed) return;
      handlers.onConnectionChange?.(true);
      handlers.onOpen?.();
    };
    socket.onmessage = (ev) => {
      if (closed || typeof ev.data !== "string") return;
      let event: DaemonEvent;
      try {
        event = JSON.parse(ev.data) as DaemonEvent;
      } catch {
        return;
      }
      handlers.onEvent(event);
    };
    socket.onclose = () => {
      if (closed) return;
      handlers.onConnectionChange?.(false);
      retry = setTimeout(connect, retryMs);
    };
  };

  connect();

  return {
    reconnect() {
      if (closed) return;
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) connect();
    },
    close() {
      closed = true;
      if (retry !== null) clearTimeout(retry);
      if (ws) {
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        ws.close();
      }
    },
  };
}
