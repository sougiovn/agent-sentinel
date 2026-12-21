import { createMemo, createSignal, createStore, type Accessor } from "solid-js";
import { isUnauthorized, isUnreachable } from "./client";
import type { DaemonConnection, HostTarget } from "./connection";
import type {
  AgentModelCatalog,
  ArtifactSummary,
  BotProfile,
  DaemonEvent,
  PendingElicitation,
  ProjectSummary,
  RemoteHostStatus,
  RoomSummary,
} from "./generated/protocol";
import { isReplayable, reduceDaemonEvent, type DaemonEffect, type RefreshTarget } from "./reducer";
import {
  allApprovals,
  allElicitations,
  applyRoomDetail,
  applySessionDetail,
  applySnapshot,
  initialDaemonState,
  pendingApprovalCount,
  resetDaemonState,
  type DaemonState,
} from "./state";
import { checkProtocol, type ProtocolCompatibility } from "./version";

/** "connecting" until the socket first opens for the current host; "offline" once it drops. */
export type EventStreamState = "connecting" | "open" | "offline";

export type DaemonNotification = Omit<Extract<DaemonEffect, { type: "notify" }>, "type">;

export interface DaemonStoreOptions {
  onError?: (message: string) => void;
  onNotification?: (notification: DaemonNotification) => void;
}

export interface SessionLoadState {
  loading: boolean;
  error: string | null;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createDaemonStore(conn: DaemonConnection, options: DaemonStoreOptions = {}) {
  const [state, setState] = createStore<DaemonState>(initialDaemonState());
  const [loads, setLoads] = createStore<Record<string, SessionLoadState>>({});
  const [remotes, setRemotes] = createSignal<RemoteHostStatus[]>([]);
  const [eventStream, setEventStream] = createSignal<EventStreamState>("connecting");
  const [authRequired, setAuthRequired] = createSignal(false);
  const [epoch, setEpoch] = createSignal(0);

  const protocol = createMemo<ProtocolCompatibility | null>(() =>
    state.status ? checkProtocol(state.status) : null,
  );
  const approvals = createMemo(() => allApprovals(state));
  const elicitations = createMemo(() => allElicitations(state));
  const approvalCount = createMemo(() => pendingApprovalCount(state));

  // Bumped on host switch so responses from the previous host are dropped.
  let generation = 0;
  const watchedSessions = new Map<string, number>();
  const watchedRooms = new Map<string, number>();
  const sessionLoadSeq = new Map<string, number>();

  function update(fn: (draft: DaemonState) => void): void {
    setState((draft) => {
      fn(draft);
    });
  }

  // The local daemon's 401s and lost connections go to the provider's recovery instead (through
  // `conn.onLocalFailure`): it re-resolves the daemon and asks for a token only if that fails.
  function fail(err: unknown): void {
    const local = conn.isLocal();
    if (isUnauthorized(err)) {
      if (!local) setAuthRequired(true);
      return;
    }
    if (local && isUnreachable(err)) return;
    options.onError?.(message(err));
  }

  // A refresh replaces whole lists with what the daemon answered, so an event that arrives while
  // the request is in flight (e.g. right after a reconnect) would be lost. Such events are kept and
  // re-applied on top of the response. Only idempotent list events are replayed; streaming deltas
  // append to timelines, which a refresh doesn't replace.
  let eventSeq = 0;
  let refreshesInFlight = 0;
  const eventsDuringRefresh: Array<{ seq: number; event: DaemonEvent }> = [];

  function replayEventsSince(seq: number): void {
    const missed = eventsDuringRefresh.filter((e) => e.seq > seq && isReplayable(e.event));
    if (missed.length === 0) return;
    setState((draft) => {
      for (const { event } of missed) reduceDaemonEvent(draft, event);
    });
  }

  /** Runs `load` for the current host and applies its result unless the host changed meanwhile. */
  async function guarded<T>(load: () => Promise<T>, apply: (value: T) => void): Promise<void> {
    const gen = generation;
    const since = eventSeq;
    refreshesInFlight++;
    try {
      const value = await load();
      if (gen === generation) {
        apply(value);
        replayEventsSince(since);
      }
    } catch (err) {
      if (gen === generation) fail(err);
    } finally {
      if (--refreshesInFlight === 0) eventsDuringRefresh.length = 0;
    }
  }

  const refreshers: Record<RefreshTarget | "repos" | "rooms" | "terminals" | "sessions", () => Promise<void>> = {
    status: () =>
      guarded(conn.api.status, (status) => {
        setAuthRequired(false);
        update((s) => {
          s.status = status;
        });
      }),
    prs: () => guarded(() => conn.api.listPrs("all"), (prs) => update((s) => void (s.prs = prs))),
    artifacts: () =>
      guarded(conn.api.listArtifacts, (res) =>
        update((s) => {
          s.artifacts = res.artifacts;
          s.artifactsTotalBytes = res.total_bytes;
        }),
      ),
    projects: () =>
      guarded(conn.api.listProjects, (projects) => update((s) => void (s.projects = projects))),
    routines: () => guarded(conn.api.listRoutines, (routines) => update((s) => void (s.routines = routines))),
    bots: () => guarded(conn.api.listBots, (bots) => update((s) => void (s.bots = bots))),
    repos: () => guarded(conn.api.listRepos, (repoView) => update((s) => void (s.repoView = repoView))),
    rooms: () => guarded(conn.api.listRooms, (rooms) => update((s) => void (s.rooms = rooms))),
    terminals: () => guarded(conn.api.listTerminals, (terminals) => update((s) => void (s.terminals = terminals))),
    sessions: () => guarded(() => conn.api.listSessions(), (sessions) => update((s) => void (s.sessions = sessions))),
    agentCatalogs: () =>
      guarded(conn.api.agentCatalogs, (catalogs) => update((s) => void (s.agentCatalogs = catalogs))),
  };

  async function refreshAll(): Promise<void> {
    const api = conn.api;
    await guarded(
      () =>
        Promise.all([
          api.status(),
          api.listSessions(),
          api.listApprovals(),
          api.listElicitations().catch(() => [] as PendingElicitation[]),
          api.listTerminals(),
          api.listPrs("all"),
          api.listProjects().catch(() => [] as ProjectSummary[]),
          api.listArtifacts().catch(() => ({ artifacts: [] as ArtifactSummary[], total_bytes: 0 })),
          api.listRoutines(),
          api.listRepos(),
          // Daemons without rooms/bots support still serve the rest.
          api.listRooms().catch(() => [] as RoomSummary[]),
          api.listBots().catch(() => [] as BotProfile[]),
        ]),
      ([status, sessions, approvals, elicitations, terminals, prs, projects, artifactsList, routines, repoView, rooms, bots]) => {
        setAuthRequired(false);
        update((s) =>
          applySnapshot(s, {
            status,
            sessions,
            approvals,
            elicitations,
            terminals,
            prs,
            projects,
            artifacts: artifactsList.artifacts,
            artifactsTotalBytes: artifactsList.total_bytes,
            routines,
            repoView,
            rooms,
            bots,
          }),
        );
        for (const sid of watchedSessions.keys()) void loadSession(sid);
        for (const rid of watchedRooms.keys()) void loadRoom(rid);
      },
    );
    // Apart from the snapshot, so a daemon without the endpoint still loads; asking for it also
    // makes the daemon probe agents whose lists are a day old.
    void guarded(
      () => api.agentCatalogs().catch(() => [] as AgentModelCatalog[]),
      (catalogs) => update((s) => void (s.agentCatalogs = catalogs)),
    );
  }

  async function refreshRemotes(): Promise<void> {
    try {
      setRemotes(await conn.localApi.listRemotes());
    } catch {
      // Older daemons have no remotes endpoint.
    }
  }

  async function loadSession(sessionId: string): Promise<void> {
    const seq = (sessionLoadSeq.get(sessionId) ?? 0) + 1;
    sessionLoadSeq.set(sessionId, seq);
    const current = () => sessionLoadSeq.get(sessionId) === seq;
    setLoads((l) => {
      l[sessionId] = { loading: true, error: null };
    });
    const gen = generation;
    const since = eventSeq;
    // A detail response is built before it lands. Keep events arriving meanwhile so a resolution
    // that beats the response is re-applied instead of being undone by its stale copy.
    refreshesInFlight++;
    try {
      const detail = await conn.api.getSession(sessionId);
      if (gen !== generation) return;
      update((s) => applySessionDetail(s, detail));
      replayEventsSince(since);
      if (current()) setLoads((l) => void (l[sessionId] = { loading: false, error: null }));
    } catch (err) {
      if (gen !== generation) return;
      const error = isUnauthorized(err) ? null : message(err);
      if (current()) setLoads((l) => void (l[sessionId] = { loading: false, error }));
      fail(err);
    } finally {
      if (--refreshesInFlight === 0) eventsDuringRefresh.length = 0;
    }
  }

  function loadRoom(roomId: string): Promise<void> {
    return guarded(
      () => conn.api.getRoom(roomId),
      (detail) => update((s) => applyRoomDetail(s, detail)),
    );
  }

  function watch(map: Map<string, number>, id: string, load: (id: string) => Promise<void>): () => void {
    map.set(id, (map.get(id) ?? 0) + 1);
    void load(id);
    return () => {
      const n = (map.get(id) ?? 1) - 1;
      if (n <= 0) map.delete(id);
      else map.set(id, n);
    };
  }

  /**
   * Drops an approval the moment it was answered, before its event lands. The event (or a stale
   * detail response) is then a no-op instead of bringing the card back.
   */
  function resolveApprovalLocally(sessionId: string, requestId: string, optionId: string | null): void {
    update((s) => {
      const list = s.approvals[sessionId];
      if (list) s.approvals[sessionId] = list.filter((a) => a.request_id !== requestId);
      for (const item of s.timelines[sessionId] ?? []) {
        if (item.type === "permission_request" && item.request_id === requestId) {
          item.resolved_option_id = optionId;
          item.cancelled = optionId === null;
        }
      }
    });
  }

  const eventListeners = new Set<(event: DaemonEvent) => void>();

  function runEffect(effect: DaemonEffect): void {
    switch (effect.type) {
      case "refresh":
        void refreshers[effect.target]();
        return;
      case "refresh_room":
        void loadRoom(effect.roomId);
        return;
      case "notify": {
        const { type: _type, ...notification } = effect;
        options.onNotification?.(notification);
        return;
      }
    }
  }

  function applyEvent(event: DaemonEvent): void {
    eventSeq++;
    if (refreshesInFlight > 0) eventsDuringRefresh.push({ seq: eventSeq, event });
    let effects: DaemonEffect[] = [];
    setState((draft) => {
      effects = reduceDaemonEvent(draft, event);
    });
    for (const effect of effects) runEffect(effect);
    for (const listener of eventListeners) listener(event);
  }

  function setActiveHost(host: HostTarget): void {
    generation++;
    conn.setActiveHost(host);
    setEventStream("connecting");
    setAuthRequired(false);
    update(resetDaemonState);
    setLoads(() => ({}));
    watchedSessions.clear();
    watchedRooms.clear();
  }

  return {
    state,
    update,
    remotes,
    /** For a remotes UI that already fetched the new list. */
    setRemotes: (list: RemoteHostStatus[]) => void setRemotes(list),
    refreshRemotes,
    eventStream,
    setEventStream,
    authRequired,
    setAuthRequired,
    protocol,
    approvals,
    elicitations,
    approvalCount,
    activeHost: conn.activeHost as Accessor<HostTarget>,
    setActiveHost,
    /** Bumping it reopens the event stream and refetches everything. */
    epoch,
    reconnect: () => setEpoch((n) => n + 1),
    refreshAll,
    refreshStatus: refreshers.status,
    refreshSessions: refreshers.sessions,
    refreshPrs: refreshers.prs,
    refreshArtifacts: refreshers.artifacts,
    refreshProjects: refreshers.projects,
    refreshRoutines: refreshers.routines,
    refreshRepos: refreshers.repos,
    refreshBots: refreshers.bots,
    refreshRooms: refreshers.rooms,
    refreshTerminals: refreshers.terminals,
    refreshAgentCatalogs: refreshers.agentCatalogs,
    loadSession,
    loadRoom,
    resolveApprovalLocally,
    sessionLoad: (sessionId: string): SessionLoadState | undefined => loads[sessionId],
    /** Keeps a session's detail loaded (and reloaded on reconnect) until the returned function runs. */
    watchSession: (sessionId: string) => watch(watchedSessions, sessionId, loadSession),
    watchRoom: (roomId: string) => watch(watchedRooms, roomId, loadRoom),
    applyEvent,
    /** Sees every event after the store has applied it (e.g. to drop a selection that was removed). */
    onEvent(listener: (event: DaemonEvent) => void): () => void {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    reportError: fail,
  };
}

export type DaemonStore = ReturnType<typeof createDaemonStore>;
