import { createContext, createEffect, createMemo, createSignal, onCleanup, onSettled, useContext, type Accessor } from "solid-js";
import type { JSX } from "@solidjs/web";
import { usePlatform } from "../platform";
import { createDaemonConnection, type DaemonConnection } from "./connection";
import { openEventStream, type EventStream } from "./events";
import type {
  ArtifactSummary,
  PendingApproval,
  PendingElicitation,
  QueuedPrompt,
  SessionSummary,
  SessionTodos,
  TimelineItem,
} from "./generated/protocol";
import { createLocalRecovery, type DaemonLinkState } from "./recovery";
import { createDaemonStore, type DaemonNotification, type DaemonStore } from "./store";

export type DaemonReadiness = "pending" | "ready" | "error";

export type DaemonContextValue = DaemonStore & {
  connection: DaemonConnection;
  api: DaemonConnection["api"];
  localApi: DaemonConnection["localApi"];
  /** Whether the local daemon has answered yet; "error" until it does, while retrying. */
  readiness: Accessor<DaemonReadiness>;
  readinessError: Accessor<string | null>;
  /** "connected" also while the first connect is still under way; the UI only flags losses. */
  connectionState: Accessor<DaemonLinkState>;
  /** Looks for the local daemon again now instead of waiting for the next backoff step. */
  retry(): void;
  /** Present when the platform can start the local daemon. Failures go to `onError`. */
  startDaemon?: () => Promise<void>;
  /** Stores a token for the local daemon, checks it against `/api/status`, and reconnects. */
  submitToken(token: string): Promise<void>;
};

const DaemonContext = createContext<DaemonContextValue>();

export interface DaemonProviderProps {
  /** Defaults to one built from the platform; apps pass their module-level one. */
  connection?: DaemonConnection;
  onError?: (message: string) => void;
  onNotification?: (notification: DaemonNotification) => void;
  children?: JSX.Element;
}

export function DaemonProvider(props: DaemonProviderProps): JSX.Element {
  const platform = usePlatform();
  const conn = props.connection ?? createDaemonConnection(platform);
  const store = createDaemonStore(conn, {
    onError: (msg) => props.onError?.(msg),
    // The daemon sends the OS notification itself while no UI window is focused (see `reportFocus`).
    onNotification: (n) => props.onNotification?.(n),
  });
  const [readiness, setReadiness] = createSignal<DaemonReadiness>("pending");
  const [readinessError, setReadinessError] = createSignal<string | null>(null);
  let stream: EventStream | null = null;

  // Tells the local daemon whether this window is focused, so it holds back OS notifications
  // while the user is looking at the app. A remote host's notifications are its own machine's.
  const reportFocus = () => {
    if (!platform.sameMachineAsDaemon || !stream || !conn.isLocal() || typeof document === "undefined") return;
    stream.send({ type: "client_state", focused: document.visibilityState !== "hidden" && document.hasFocus() });
  };

  const markReady = () => {
    if (readiness() === "ready") return;
    setReadinessError(null);
    setReadiness("ready");
    void store.refreshRemotes();
  };
  const recovery = createLocalRecovery(conn, {
    onReconnected() {
      markReady();
      store.reconnect();
    },
    onUnauthorized() {
      markReady();
      store.setAuthRequired(true);
    },
    onDown(error) {
      // Once the app has shown data it stays up, with the offline banner, while the daemon is gone.
      if (readiness() === "ready") return;
      setReadinessError(error);
      setReadiness("error");
    },
  });
  recovery.start();
  onCleanup(() => recovery.dispose());

  onCleanup(
    conn.onLocalFailure(() => {
      if (!store.authRequired()) recovery.recover();
    }),
  );

  // The stream follows the active host and the token; it stays closed while the daemon wants a
  // token, and a submitted token reopens it.
  createEffect(
    () => ({
      ready: readiness() === "ready",
      host: store.activeHost(),
      epoch: store.epoch(),
      auth: store.authRequired(),
    }),
    ({ ready, auth }) => {
      store.setEventStream("connecting");
      if (!ready || auth) return;
      // The local daemon's stream leaves reconnecting to `recovery`, which re-resolves the
      // address first; a remote host's address is fixed, so its stream retries by itself.
      const local = conn.isLocal();
      if (!local) recovery.stop();
      void store.refreshAll();
      const s = openEventStream(
        conn.client,
        {
          onEvent: store.applyEvent,
          onOpen: () => {
            if (local) recovery.stop();
            reportFocus();
            void store.refreshAll();
          },
          onConnectionChange: (up) => {
            store.setEventStream(up ? "open" : "offline");
            if (!up && local) recovery.recover();
          },
        },
        { retry: !local },
      );
      stream = s;
      return () => {
        s.close();
        if (stream === s) stream = null;
      };
    },
  );

  // A backgrounded tab or a suspended iOS PWA misses events, so resume refetches.
  onSettled(() => {
    const resume = () => {
      if (document.visibilityState === "hidden") return;
      if (recovery.recovering()) {
        recovery.recover(true);
        return;
      }
      stream?.reconnect();
      if (readiness() === "ready" && !store.authRequired()) void store.refreshAll();
    };
    const onFocus = () => {
      if (recovery.recovering()) recovery.recover(true);
      else stream?.reconnect();
    };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("online", resume);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", reportFocus);
    window.addEventListener("focus", reportFocus);
    window.addEventListener("blur", reportFocus);
    return () => {
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("online", resume);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", reportFocus);
      window.removeEventListener("focus", reportFocus);
      window.removeEventListener("blur", reportFocus);
    };
  });

  const value: DaemonContextValue = {
    ...store,
    connection: conn,
    api: conn.api,
    localApi: conn.localApi,
    readiness,
    readinessError,
    connectionState: recovery.state,
    retry: () => recovery.recover(true),
    startDaemon: platform.startDaemon
      ? async () => {
          try {
            await platform.startDaemon?.();
          } catch (err) {
            props.onError?.(err instanceof Error ? err.message : String(err));
          }
          recovery.recover(true);
        }
      : undefined,
    async submitToken(token) {
      await conn.setToken(token);
      await conn.api.status();
      store.setAuthRequired(false);
      store.reconnect();
    },
  };

  return <DaemonContext value={value}>{props.children}</DaemonContext>;
}

export function useDaemon(): DaemonContextValue {
  return useContext(DaemonContext);
}

export function useSessions(): Accessor<SessionSummary[]> {
  const daemon = useDaemon();
  return () => daemon.state.sessions;
}

export function useApprovals() {
  const daemon = useDaemon();
  return {
    /** Every pending approval, oldest first. */
    all: daemon.approvals,
    bySession: () => daemon.state.approvals,
    /** Every pending question, oldest first. */
    elicitations: daemon.elicitations,
    count: daemon.approvalCount,
  };
}

export function usePrs() {
  const daemon = useDaemon();
  return () => daemon.state.prs;
}

export function useProjects() {
  const daemon = useDaemon();
  return () => daemon.state.projects;
}

export function useRoutines() {
  const daemon = useDaemon();
  return () => daemon.state.routines;
}

export function useArtifacts(): Accessor<ArtifactSummary[]> {
  const daemon = useDaemon();
  return () => daemon.state.artifacts;
}

export function useArtifactsTotalBytes(): Accessor<number> {
  const daemon = useDaemon();
  return () => daemon.state.artifactsTotalBytes;
}

export function useTerminals() {
  const daemon = useDaemon();
  return () => daemon.state.terminals;
}

export function useRooms() {
  const daemon = useDaemon();
  return () => daemon.state.rooms;
}

export function useBots() {
  const daemon = useDaemon();
  return () => daemon.state.bots;
}

export function useRemotes() {
  const daemon = useDaemon();
  return daemon.remotes;
}

export function useDaemonStatus() {
  const daemon = useDaemon();
  return () => daemon.state.status;
}

export function useConnectionState() {
  const daemon = useDaemon();
  return {
    eventStream: daemon.eventStream,
    state: daemon.connectionState,
    authRequired: daemon.authRequired,
    protocol: daemon.protocol,
    activeHost: daemon.activeHost,
  };
}

export interface SessionDetailView {
  session: Accessor<SessionSummary | null>;
  timeline: Accessor<TimelineItem[]>;
  approvals: Accessor<PendingApproval[]>;
  elicitations: Accessor<PendingElicitation[]>;
  todos: Accessor<SessionTodos | null>;
  queue: Accessor<QueuedPrompt[]>;
  /** True until the first detail fetch for the session lands (and not after it failed). */
  loading: Accessor<boolean>;
  error: Accessor<string | null>;
  hasOlder: Accessor<boolean>;
  hasNewer: Accessor<boolean>;
  loadingOlder: Accessor<boolean>;
  loadingNewer: Accessor<boolean>;
  olderError: Accessor<string | null>;
  newerError: Accessor<string | null>;
  /** Cursor the initial window was opened around (from a saved bookmark), if any. */
  anchorCursor: Accessor<string | null>;
  loadOlder(): Promise<void>;
  loadNewer(): Promise<void>;
  /** Replaces the loaded window with the live tail and resumes following it. */
  jumpToLatest(): Promise<void>;
  reload(): void;
}

/** Loads `id`'s detail while it is selected and keeps it fresh across reconnects. */
export function useSessionDetail(id: Accessor<string | null | undefined>): SessionDetailView {
  const daemon = useDaemon();
  createEffect(id, (sid) => (sid ? daemon.watchSession(sid) : undefined));
  const s = daemon.state;
  return {
    session: createMemo(() => {
      const sid = id();
      return sid ? (s.sessions.find((x) => x.id === sid) ?? s.archivedSessions[sid] ?? null) : null;
    }),
    timeline: () => {
      const sid = id();
      return sid ? (s.timelines[sid] ?? []) : [];
    },
    approvals: () => {
      const sid = id();
      return sid ? (s.approvals[sid] ?? []) : [];
    },
    elicitations: () => {
      const sid = id();
      return sid ? (s.elicitations[sid] ?? []) : [];
    },
    todos: () => {
      const sid = id();
      return sid ? (s.todos[sid] ?? null) : null;
    },
    queue: () => {
      const sid = id();
      return sid ? (s.queues[sid] ?? []) : [];
    },
    loading: () => {
      const sid = id();
      if (!sid) return false;
      const load = daemon.sessionLoad(sid);
      if (load?.error) return false;
      return Boolean(load?.loading) || !s.loadedSessions[sid];
    },
    error: () => {
      const sid = id();
      return sid ? (daemon.sessionLoad(sid)?.error ?? null) : null;
    },
    hasOlder: () => {
      const sid = id();
      return sid ? Boolean(s.timelinePages[sid]?.olderOffset) : false;
    },
    hasNewer: () => {
      const sid = id();
      return sid ? Boolean(s.timelinePages[sid]?.newerOffset) : false;
    },
    loadingOlder: () => {
      const sid = id();
      return sid ? Boolean(s.timelinePages[sid]?.loadingOlder) : false;
    },
    loadingNewer: () => {
      const sid = id();
      return sid ? Boolean(s.timelinePages[sid]?.loadingNewer) : false;
    },
    olderError: () => {
      const sid = id();
      return sid ? (s.timelinePages[sid]?.olderError ?? null) : null;
    },
    newerError: () => {
      const sid = id();
      return sid ? (s.timelinePages[sid]?.newerError ?? null) : null;
    },
    anchorCursor: () => {
      const sid = id();
      return sid ? (s.timelinePages[sid]?.anchorCursor ?? null) : null;
    },
    loadOlder: () => {
      const sid = id();
      return sid ? daemon.loadOlder(sid) : Promise.resolve();
    },
    loadNewer: () => {
      const sid = id();
      return sid ? daemon.loadNewer(sid) : Promise.resolve();
    },
    jumpToLatest: () => {
      const sid = id();
      return sid ? daemon.jumpToLatest(sid) : Promise.resolve();
    },
    reload: () => {
      const sid = id();
      if (sid) void daemon.reloadSession(sid);
    },
  };
}

/** Loads a room's detail (messages, approvals) while it is selected. */
export function useRoomDetail(id: Accessor<string | null | undefined>) {
  const daemon = useDaemon();
  createEffect(id, (rid) => (rid ? daemon.watchRoom(rid) : undefined));
  const s = daemon.state;
  return {
    room: () => {
      const rid = id();
      return rid ? (s.rooms.find((r) => r.id === rid) ?? s.roomDetails[rid]?.room ?? null) : null;
    },
    detail: () => {
      const rid = id();
      return rid ? (s.roomDetails[rid] ?? null) : null;
    },
    liveStream: () => {
      const rid = id();
      return rid ? (s.roomStreams[rid] ?? null) : null;
    },
    reload: () => {
      const rid = id();
      return rid ? daemon.loadRoom(rid) : Promise.resolve();
    },
  };
}
