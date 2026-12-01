import { backoffDelay } from "./backoff";
import type { DaemonClient } from "./client";
import type { DaemonEvent, EventsClientMsg } from "./generated/protocol";

export interface EventStreamHandlers {
  onEvent: (event: DaemonEvent) => void;
  /** Fires on every (re)connect, so callers can refetch what they may have missed. */
  onOpen?: () => void;
  onConnectionChange?: (connected: boolean) => void;
}

export interface EventStream {
  /** Reconnect now if the socket is down (e.g. the app returned to the foreground). */
  reconnect(): void;
  /** Sends to the daemon while the socket is open; dropped otherwise (resend from `onOpen`). */
  send(msg: EventsClientMsg): void;
  close(): void;
}

export interface EventStreamOptions {
  /**
   * Reconnect with backoff whenever the socket drops (default). Off when the caller owns
   * reconnecting, e.g. for the local daemon, whose address has to be resolved again first.
   */
  retry?: boolean;
}

/** The daemon's `/ws` event stream. */
export function openEventStream(
  client: DaemonClient,
  handlers: EventStreamHandlers,
  options: EventStreamOptions = {},
): EventStream {
  let closed = false;
  let ws: WebSocket | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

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
      attempt = 0;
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
      if (options.retry !== false) retry = setTimeout(connect, backoffDelay(attempt++));
    };
  };

  connect();

  return {
    reconnect() {
      if (closed) return;
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) connect();
    },
    send(msg) {
      if (closed || ws?.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(JSON.stringify(msg));
      } catch {
        // the socket closed under us; onclose reconnects and onOpen resends
      }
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
