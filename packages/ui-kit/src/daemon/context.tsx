import { createContext, createEffect, createMemo, createSignal, onCleanup, onSettled, useContext, type Accessor } from "solid-js";
import type { JSX } from "@solidjs/web";
import { usePlatform } from "../platform";
import { createDaemonConnection, type DaemonConnection } from "./connection";
import type { DaemonApi } from "./endpoints";
import { openEventStream, type EventStream } from "./events";
import type {
  ArtifactSummary,
  PendingApproval,
  PendingElicitation,
  PrListEntry,
  ProjectSummary,
  QueuedPrompt,
  RemoteHostStatus,
  RoomSummary,
  RoutineListEntry,
  SessionSummary,
  SessionTodos,
  TerminalSummary,
  TimelineItem,
} from "./generated/protocol";
import { LOCAL_HOST_ID, normalizeHostId, type HostDescriptor, type WithHost } from "./hosts";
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
  /** Refreshes the configured remote list from the local daemon and syncs live multi-host streams. */
  syncRemotes(): Promise<RemoteHostStatus[]>;
  /** Connects a remote host (opening its SSH tunnel if needed) and attaches its live stream + store. */
  connectRemoteHost(id: string, options?: { force?: boolean; initial?: RemoteHostStatus }): Promise<boolean>;
  /** Disconnects a remote host, closes its live stream, and detaches its store. */
  disconnectRemoteHost(id: string): Promise<void>;
};

const DaemonContext = createContext<DaemonContextValue>();

export interface DaemonProviderProps {
  /** Defaults to one built from the platform; apps pass their module-level one. */
  connection?: DaemonConnection;
  onError?: (message: string) => void;
  onNotification?: (notification: DaemonNotification) => void;
  children?: JSX.Element;
}

interface ActiveRemoteStream {
  stream: EventStream;
  baseUrl: string;
  token: string | null;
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
  let disposed = false;

  const remoteStreams = new Map<string, ActiveRemoteStream>();
  const connectInFlight = new Map<string, Promise<boolean>>();
  const manuallyDisconnected = new Set<string>();

  function closeRemoteStream(id: string): void {
    const active = remoteStreams.get(id);
    if (!active) return;
    active.stream.close();
    remoteStreams.delete(id);
  }

  onCleanup(() => {
    disposed = true;
    for (const active of remoteStreams.values()) active.stream.close();
    remoteStreams.clear();
  });

  async function connectRemoteHost(
    id: string,
    options: { force?: boolean; initial?: RemoteHostStatus } = {},
  ): Promise<boolean> {
    const existing = connectInFlight.get(id);
    if (existing) return existing;

    const run = async (): Promise<boolean> => {
      manuallyDisconnected.delete(id);
      store.setRemoteConnectingState(id, true);
      store.setRemoteErrorState(id, null);
      try {
        let current = options.initial ?? store.remotes().find((r) => r.id === id) ?? null;
        const needDaemonConnect =
          options.force || !current || !current.effective_url || (!current.connected && current.transport === "ssh_tunnel");
        if (needDaemonConnect) {
          current = await conn.localApi.connectRemote(id);
          if (!disposed && current) {
            const updated = current;
            store.setRemotes(store.remotes().map((r) => (r.id === updated.id ? updated : r)));
          }
        }
        if (disposed) return false;
        if (!current?.effective_url) {
          store.setRemoteErrorState(id, current?.error ?? `Remote host "${current?.name ?? id}" has no endpoint URL`);
          return false;
        }
        const { token } = await conn.localApi.remoteToken(id).catch(() => ({ token: null }));
        if (disposed) return false;

        const normalizedUrl = current.effective_url.replace(/\/+$/, "");
        const prev = remoteStreams.get(id);
        const hostStore = store.attachRemoteHost({
          id: current.id,
          name: current.name,
          baseUrl: normalizedUrl,
          token,
        });

        if (prev && prev.baseUrl === normalizedUrl && prev.token === token) {
          prev.stream.reconnect();
          void hostStore.refreshAll();
          return true;
        }

        closeRemoteStream(id);
        hostStore.setEventStream("connecting");
        void hostStore.refreshAll();
        const remoteStream = openEventStream(
          conn.hostClient(id),
          {
            onEvent: hostStore.applyEvent,
            onOpen: () => {
              hostStore.setEventStream("open");
              void hostStore.refreshAll();
            },
            onConnectionChange: (up) => {
              hostStore.setEventStream(up ? "open" : "offline");
            },
          },
          { retry: true },
        );
        remoteStreams.set(id, { stream: remoteStream, baseUrl: normalizedUrl, token });
        return true;
      } catch (err) {
        if (!disposed) {
          store.setRemoteErrorState(id, err instanceof Error ? err.message : String(err));
        }
        return false;
      } finally {
        if (!disposed) store.setRemoteConnectingState(id, false);
        connectInFlight.delete(id);
      }
    };

    const promise = run();
    connectInFlight.set(id, promise);
    return promise;
  }

  async function disconnectRemoteHost(id: string): Promise<void> {
    manuallyDisconnected.add(id);
    closeRemoteStream(id);
    store.detachRemoteHost(id);
    store.setRemoteConnectingState(id, false);
    store.setRemoteErrorState(id, null);
    try {
      await conn.localApi.disconnectRemote(id);
    } finally {
      if (!disposed) await store.refreshRemotes();
    }
  }

  async function syncRemotes(): Promise<RemoteHostStatus[]> {
    const list = await store.refreshRemotes();
    if (disposed) return list;
    const known = new Set(list.map((r) => r.id));
    for (const id of [...remoteStreams.keys()]) {
      if (!known.has(id)) {
        closeRemoteStream(id);
        store.detachRemoteHost(id);
        manuallyDisconnected.delete(id);
      }
    }
    for (const r of list) {
      if (manuallyDisconnected.has(r.id)) continue;
      const shouldAttach = r.auto_connect !== false || (r.connected && Boolean(r.effective_url));
      if (!shouldAttach) continue;
      const active = remoteStreams.get(r.id);
      const nextUrl = r.effective_url?.replace(/\/+$/, "") ?? null;
      if (!active || (nextUrl && active.baseUrl !== nextUrl)) {
        void connectRemoteHost(r.id, { initial: r });
      }
    }
    return list;
  }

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

  // The local stream follows readiness/token; once local is up, remote hosts sync and connect
  // concurrently alongside it.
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
      const local = conn.isLocal();
      if (!local) recovery.stop();
      void store.refreshAll(LOCAL_HOST_ID);
      if (local) void syncRemotes();
      const s = openEventStream(
        conn.client,
        {
          onEvent: (ev) => store.applyEvent(ev, LOCAL_HOST_ID),
          onOpen: () => {
            if (local) recovery.stop();
            reportFocus();
            void store.refreshAll(LOCAL_HOST_ID);
            if (local) void syncRemotes();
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

  // A backgrounded tab or a suspended iOS PWA misses events, so resume refetches all hosts.
  onSettled(() => {
    const reconnectRemotes = () => {
      for (const active of remoteStreams.values()) active.stream.reconnect();
    };
    const resume = () => {
      if (document.visibilityState === "hidden") return;
      if (recovery.recovering()) {
        recovery.recover(true);
        return;
      }
      stream?.reconnect();
      reconnectRemotes();
      if (readiness() === "ready" && !store.authRequired()) void store.refreshAll();
    };
    const onFocus = () => {
      if (recovery.recovering()) recovery.recover(true);
      else {
        stream?.reconnect();
        reconnectRemotes();
      }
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
    syncRemotes,
    connectRemoteHost,
    disconnectRemoteHost,
  };

  return <DaemonContext value={value}>{props.children}</DaemonContext>;
}

export function useDaemon(): DaemonContextValue {
  return useContext(DaemonContext);
}

export function useHosts(): Accessor<HostDescriptor[]> {
  const daemon = useDaemon();
  return daemon.hosts;
}

export function useHostApi(hostId?: Accessor<string | null | undefined>): () => DaemonApi {
  const daemon = useDaemon();
  return () => daemon.apiFor(hostId?.() ?? LOCAL_HOST_ID);
}

export function useSessions(): Accessor<WithHost<SessionSummary>[]> {
  const daemon = useDaemon();
  return daemon.allSessions;
}

export function useApprovals() {
  const daemon = useDaemon();
  return {
    /** Every pending approval across all connected hosts, oldest first. */
    all: daemon.approvals,
    bySession: (hostId?: string) => daemon.stateFor(hostId).approvals,
    /** Every pending question across all connected hosts, oldest first. */
    elicitations: daemon.elicitations,
    count: daemon.approvalCount,
  };
}

export function usePrs(): Accessor<WithHost<PrListEntry>[]> {
  const daemon = useDaemon();
  return daemon.allPrs;
}

export function useProjects(): Accessor<WithHost<ProjectSummary>[]> {
  const daemon = useDaemon();
  return daemon.allProjects;
}

export function useRoutines(): Accessor<WithHost<RoutineListEntry>[]> {
  const daemon = useDaemon();
  return daemon.allRoutines;
}

export function useArtifacts(): Accessor<WithHost<ArtifactSummary>[]> {
  const daemon = useDaemon();
  return daemon.allArtifacts;
}

export function useArtifactsTotalBytes(): Accessor<number> {
  const daemon = useDaemon();
  return daemon.allArtifactsTotalBytes;
}

export function useTerminals(): Accessor<WithHost<TerminalSummary>[]> {
  const daemon = useDaemon();
  return daemon.allTerminals;
}

export function useRooms(): Accessor<WithHost<RoomSummary>[]> {
  const daemon = useDaemon();
  return daemon.allRooms;
}

export function useBots(hostId?: Accessor<string | null | undefined>) {
  const daemon = useDaemon();
  return () => daemon.stateFor(hostId?.() ?? LOCAL_HOST_ID).bots;
}

export function useRemotes() {
  const daemon = useDaemon();
  return daemon.remotes;
}

export function useDaemonStatus(hostId?: Accessor<string | null | undefined>) {
  const daemon = useDaemon();
  return () => daemon.stateFor(hostId?.() ?? LOCAL_HOST_ID).status;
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
  hostId: Accessor<string>;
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

/** Loads `id`'s detail on `hostId` while it is selected and keeps it fresh across reconnects. */
export function useSessionDetail(
  id: Accessor<string | null | undefined>,
  hostId?: Accessor<string | null | undefined>,
): SessionDetailView {
  const daemon = useDaemon();
  const resolvedHost = () => normalizeHostId(hostId?.());
  createEffect(
    () => ({ sid: id(), hid: resolvedHost(), ready: daemon.hostStore(resolvedHost()) !== null }),
    ({ sid, hid, ready }) => (sid && ready ? daemon.watchSession(sid, hid) : undefined),
  );
  const state = () => daemon.stateFor(resolvedHost());
  return {
    hostId: resolvedHost,
    session: createMemo(() => {
      const sid = id();
      const s = state();
      return sid ? (s.sessions.find((x) => x.id === sid) ?? s.archivedSessions[sid] ?? null) : null;
    }),
    timeline: () => {
      const sid = id();
      return sid ? (state().timelines[sid] ?? []) : [];
    },
    approvals: () => {
      const sid = id();
      return sid ? (state().approvals[sid] ?? []) : [];
    },
    elicitations: () => {
      const sid = id();
      return sid ? (state().elicitations[sid] ?? []) : [];
    },
    todos: () => {
      const sid = id();
      return sid ? (state().todos[sid] ?? null) : null;
    },
    queue: () => {
      const sid = id();
      return sid ? (state().queues[sid] ?? []) : [];
    },
    loading: () => {
      const sid = id();
      if (!sid) return false;
      const hid = resolvedHost();
      if (!daemon.hostStore(hid)) return true;
      const load = daemon.sessionLoad(sid, hid);
      if (load?.error) return false;
      return Boolean(load?.loading) || !state().loadedSessions[sid];
    },
    error: () => {
      const sid = id();
      return sid ? (daemon.sessionLoad(sid, resolvedHost())?.error ?? null) : null;
    },
    hasOlder: () => {
      const sid = id();
      return sid ? Boolean(state().timelinePages[sid]?.olderOffset) : false;
    },
    hasNewer: () => {
      const sid = id();
      return sid ? Boolean(state().timelinePages[sid]?.newerOffset) : false;
    },
    loadingOlder: () => {
      const sid = id();
      return sid ? Boolean(state().timelinePages[sid]?.loadingOlder) : false;
    },
    loadingNewer: () => {
      const sid = id();
      return sid ? Boolean(state().timelinePages[sid]?.loadingNewer) : false;
    },
    olderError: () => {
      const sid = id();
      return sid ? (state().timelinePages[sid]?.olderError ?? null) : null;
    },
    newerError: () => {
      const sid = id();
      return sid ? (state().timelinePages[sid]?.newerError ?? null) : null;
    },
    anchorCursor: () => {
      const sid = id();
      return sid ? (state().timelinePages[sid]?.anchorCursor ?? null) : null;
    },
    loadOlder: () => {
      const sid = id();
      return sid ? daemon.loadOlder(sid, resolvedHost()) : Promise.resolve();
    },
    loadNewer: () => {
      const sid = id();
      return sid ? daemon.loadNewer(sid, resolvedHost()) : Promise.resolve();
    },
    jumpToLatest: () => {
      const sid = id();
      return sid ? daemon.jumpToLatest(sid, resolvedHost()) : Promise.resolve();
    },
    reload: () => {
      const sid = id();
      if (sid) void daemon.reloadSession(sid, resolvedHost());
    },
  };
}

/** Loads a room's detail (messages, approvals) on `hostId` while it is selected. */
export function useRoomDetail(
  id: Accessor<string | null | undefined>,
  hostId?: Accessor<string | null | undefined>,
) {
  const daemon = useDaemon();
  const resolvedHost = () => normalizeHostId(hostId?.());
  createEffect(
    () => ({ rid: id(), hid: resolvedHost(), ready: daemon.hostStore(resolvedHost()) !== null }),
    ({ rid, hid, ready }) => (rid && ready ? daemon.watchRoom(rid, hid) : undefined),
  );
  const state = () => daemon.stateFor(resolvedHost());
  return {
    hostId: resolvedHost,
    room: () => {
      const rid = id();
      const s = state();
      return rid ? (s.rooms.find((r) => r.id === rid) ?? s.roomDetails[rid]?.room ?? null) : null;
    },
    detail: () => {
      const rid = id();
      return rid ? (state().roomDetails[rid] ?? null) : null;
    },
    liveStream: () => {
      const rid = id();
      return rid ? (state().roomStreams[rid] ?? null) : null;
    },
    reload: () => {
      const rid = id();
      return rid ? daemon.loadRoom(rid, resolvedHost()) : Promise.resolve();
    },
  };
}
