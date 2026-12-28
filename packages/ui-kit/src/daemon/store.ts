import { createMemo, createSignal, createStore, type Accessor } from "solid-js";
import { TIMELINE_PAGE_SIZE, timelineItemCursor } from "../lib/timeline";
import { clearSessionBookmark, readSessionBookmark } from "../lib/session-bookmarks";
import { DaemonError, isUnauthorized, isUnreachable } from "./client";
import type { DaemonConnection, HostTarget } from "./connection";
import type { DaemonApi } from "./endpoints";
import type {
  AgentModelCatalog,
  ArtifactSummary,
  BotProfile,
  DaemonEvent,
  PendingApproval,
  PendingElicitation,
  PrListEntry,
  ProjectSummary,
  RemoteHostStatus,
  RoomSummary,
  RoutineListEntry,
  SessionDetail,
  SessionSummary,
  TerminalSummary,
  TimelineItem,
} from "./generated/protocol";
import {
  LOCAL_HOST_ID,
  LOCAL_HOST_NAME,
  isLocalHost,
  normalizeHostId,
  withHost,
  type HostConnectionState,
  type HostDescriptor,
  type WithHost,
} from "./hosts";
import { isReplayable, reduceDaemonEvent, type DaemonEffect, type RefreshTarget } from "./reducer";
import {
  allApprovals,
  allElicitations,
  applyLiveMessageDelta,
  applyLiveTimelineItem,
  applyNewerTimelinePage,
  applyOlderTimelinePage,
  applyReconciledMessageDelta,
  applyRoomDetail,
  applySessionDetail,
  applySessionMetadata,
  applySnapshot,
  initialDaemonState,
  isTimelineGap,
  mergeLatestTimelinePage,
  pendingApprovalCount,
  resetDaemonState,
  sessionDetailPageOffsets,
  timelineEventMatchesLoaded,
  type DaemonState,
} from "./state";
import { checkProtocol, type ProtocolCompatibility } from "./version";

/** "connecting" until the socket first opens for the host; "offline" once it drops. */
export type EventStreamState = "connecting" | "open" | "offline";

export type DaemonNotification = Omit<Extract<DaemonEffect, { type: "notify" }>, "type"> & {
  hostId: string;
  hostName: string;
};

export interface DaemonStoreOptions {
  onError?: (message: string) => void;
  onNotification?: (notification: DaemonNotification) => void;
}

export interface SessionLoadState {
  loading: boolean;
  error: string | null;
}

type TimelineEvent = Extract<DaemonEvent, { type: "timeline_item" | "message_delta" }>;
interface DeferredTimelineEvent {
  seq: number;
  event: TimelineEvent;
}

function isTimelineEvent(event: DaemonEvent): event is TimelineEvent {
  return event.type === "timeline_item" || event.type === "message_delta";
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isBadRequest(err: unknown): boolean {
  return err instanceof DaemonError && err.status === 400;
}

const EMPTY_DAEMON_STATE: DaemonState = Object.freeze(initialDaemonState());

export interface HostStoreOptions {
  hostId: string;
  hostName: () => string;
  api: () => DaemonApi;
  isLocal: () => boolean;
  onError?: (message: string) => void;
  onNotification?: (notification: DaemonNotification) => void;
  onEvent?: (event: DaemonEvent, hostId: string) => void;
}

/** Reactive mirror and timeline pagination state for a single daemon host. */
export function createHostStore(options: HostStoreOptions) {
  const [state, setState] = createStore<DaemonState>(initialDaemonState());
  const [loads, setLoads] = createStore<Record<string, SessionLoadState>>({});
  const [eventStream, setEventStream] = createSignal<EventStreamState>("connecting");
  const [authRequired, setAuthRequired] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const protocol = createMemo<ProtocolCompatibility | null>(() =>
    state.status ? checkProtocol(state.status) : null,
  );
  const approvals = createMemo(() => allApprovals(state));
  const elicitations = createMemo(() => allElicitations(state));
  const approvalCount = createMemo(() => pendingApprovalCount(state));

  // Bumped on reset/dispose so in-flight responses are dropped.
  let generation = 0;
  const watchedSessions = new Map<string, number>();
  const watchedRooms = new Map<string, number>();
  const sessionLoadSeq = new Map<string, number>();
  const initialLoads = new Map<string, { generation: number; promise: Promise<void> }>();
  const olderRequests = new Map<string, number>();
  const newerRequests = new Map<string, number>();
  const metadataRequests = new Map<string, number>();
  const catchUpRequests = new Map<string, number>();
  let pageRequestSeq = 0;
  // Bumped whenever the loaded window is replaced, so stale page responses are ignored.
  const timelineEpochs = new Map<string, number>();
  // Live timeline events skipped while a session window has a gap; replayed when it reaches the tail.
  const deferredTimeline = new Map<string, DeferredTimelineEvent[]>();

  function update(fn: (draft: DaemonState) => void): void {
    setState((draft) => {
      fn(draft);
    });
  }

  function startRequest(map: Map<string, number>, id: string): number | null {
    if (map.has(id)) return null;
    const token = ++pageRequestSeq;
    map.set(id, token);
    return token;
  }

  function finishRequest(map: Map<string, number>, id: string, token: number): void {
    if (map.get(id) === token) map.delete(id);
  }

  function bumpTimelineEpoch(sessionId: string): number {
    const next = (timelineEpochs.get(sessionId) ?? 0) + 1;
    timelineEpochs.set(sessionId, next);
    olderRequests.delete(sessionId);
    newerRequests.delete(sessionId);
    return next;
  }

  function timelineEpoch(sessionId: string): number {
    return timelineEpochs.get(sessionId) ?? 0;
  }

  // The local daemon's 401s and lost connections go to the provider's recovery instead (through
  // `conn.onLocalFailure`): it re-resolves the daemon and asks for a token only if that fails.
  function fail(err: unknown): void {
    const local = options.isLocal();
    if (isUnauthorized(err)) {
      if (!local) {
        setAuthRequired(true);
        setError("Unauthorized (check remote token)");
      }
      return;
    }
    if (isUnreachable(err)) {
      if (!local) setError(message(err));
      return;
    }
    const msg = message(err);
    if (!local) setError(msg);
    options.onError?.(local ? msg : `[${options.hostName()}] ${msg}`);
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

  function enqueueDeferredTimeline(sessionId: string, seq: number, event: TimelineEvent): void {
    const list = deferredTimeline.get(sessionId);
    if (list) list.push({ seq, event });
    else deferredTimeline.set(sessionId, [{ seq, event }]);
  }

  /** Drains events deferred before/during a full window load, plus live events in flight since `since`. */
  function collectTimelineEvents(sessionId: string, since: number): DeferredTimelineEvent[] {
    const bySeq = new Map<number, TimelineEvent>();
    for (const item of deferredTimeline.get(sessionId) ?? []) bySeq.set(item.seq, item.event);
    deferredTimeline.delete(sessionId);
    for (const item of eventsDuringRefresh) {
      if (item.seq <= since) continue;
      if (!isTimelineEvent(item.event)) continue;
      if (item.event.session_id !== sessionId) continue;
      bySeq.set(item.seq, item.event);
    }
    return [...bySeq.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([seq, event]) => ({ seq, event }));
  }

  function applyTimelineEventsAtTail(s: DaemonState, sessionId: string, events: DeferredTimelineEvent[]): void {
    for (const { event } of events) {
      if (event.type === "timeline_item") applyLiveTimelineItem(s, sessionId, event.item);
    }
    // Group streamed chunks by message so a fetched page that already contains the text isn't duplicated.
    const deltas = new Map<
      string,
      { kind: "agent_message" | "agent_thought"; message_id: string; text: string; ts_ms: number }
    >();
    for (const { event } of events) {
      if (event.type !== "message_delta") continue;
      const key = `${event.kind}:${event.message_id}`;
      const current = deltas.get(key);
      if (current) current.text += event.delta;
      else deltas.set(key, { kind: event.kind, message_id: event.message_id, text: event.delta, ts_ms: event.ts_ms });
    }
    for (const delta of deltas.values()) {
      applyReconciledMessageDelta(s, sessionId, {
        kind: delta.kind,
        message_id: delta.message_id,
        delta: delta.text,
        ts_ms: delta.ts_ms,
      });
    }
  }

  function flushDeferredTimeline(sessionId: string): void {
    const queued = deferredTimeline.get(sessionId);
    if (!queued || queued.length === 0) return;
    deferredTimeline.delete(sessionId);
    update((s) => {
      if (!s.timelines[sessionId]) s.timelines[sessionId] = [];
      applyTimelineEventsAtTail(s, sessionId, queued);
    });
  }

  function applyFullSessionLoad(sessionId: string, detail: SessionDetail, anchor: string | null, since: number): void {
    const events = collectTimelineEvents(sessionId, since);
    const tail = sessionDetailPageOffsets(detail).newerOffset == null;
    const leftover: DeferredTimelineEvent[] = [];
    update((s) => {
      applySessionDetail(s, detail, { anchorCursor: anchor });
      if (tail) {
        if (events.length > 0) applyTimelineEventsAtTail(s, sessionId, events);
        return;
      }
      for (const item of events) {
        if (!timelineEventMatchesLoaded(s, sessionId, item.event)) {
          leftover.push(item);
          continue;
        }
        if (item.event.type === "timeline_item") applyLiveTimelineItem(s, sessionId, item.event.item);
        else applyLiveMessageDelta(s, sessionId, item.event);
      }
    });
    if (leftover.length > 0) {
      const existing = deferredTimeline.get(sessionId) ?? [];
      deferredTimeline.set(sessionId, [...existing, ...leftover].sort((a, b) => a.seq - b.seq));
    }
  }

  /** Runs `load` for this host and applies its result unless the host was reset/disposed meanwhile. */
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
      guarded(
        () => options.api().status(),
        (status) => {
          setAuthRequired(false);
          setError(null);
          update((s) => {
            s.status = status;
          });
        },
      ),
    prs: () => guarded(() => options.api().listPrs("all"), (prs) => update((s) => void (s.prs = prs))),
    artifacts: () =>
      guarded(
        () => options.api().listArtifacts(),
        (res) =>
          update((s) => {
            s.artifacts = res.artifacts;
            s.artifactsTotalBytes = res.total_bytes;
          }),
      ),
    projects: () =>
      guarded(() => options.api().listProjects(), (projects) => update((s) => void (s.projects = projects))),
    routines: () =>
      guarded(() => options.api().listRoutines(), (routines) => update((s) => void (s.routines = routines))),
    bots: () => guarded(() => options.api().listBots(), (bots) => update((s) => void (s.bots = bots))),
    repos: () => guarded(() => options.api().listRepos(), (repoView) => update((s) => void (s.repoView = repoView))),
    rooms: () => guarded(() => options.api().listRooms(), (rooms) => update((s) => void (s.rooms = rooms))),
    terminals: () =>
      guarded(() => options.api().listTerminals(), (terminals) => update((s) => void (s.terminals = terminals))),
    sessions: () =>
      guarded(() => options.api().listSessions(), (sessions) => update((s) => void (s.sessions = sessions))),
    agentCatalogs: () =>
      guarded(
        () => options.api().agentCatalogs(),
        (catalogs) => update((s) => void (s.agentCatalogs = catalogs)),
      ),
  };

  async function refreshAll(): Promise<void> {
    const api = options.api();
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
        setError(null);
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
        for (const sid of watchedSessions.keys()) refreshWatchedSession(sid);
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

  function loadSession(sessionId: string, loadOptions: { force?: boolean } = {}): Promise<void> {
    const gen = generation;
    if (!loadOptions.force) {
      const existing = initialLoads.get(sessionId);
      if (existing && existing.generation === gen) return existing.promise;
    }
    const seq = (sessionLoadSeq.get(sessionId) ?? 0) + 1;
    sessionLoadSeq.set(sessionId, seq);
    const current = () => sessionLoadSeq.get(sessionId) === seq;
    setLoads((l) => {
      l[sessionId] = { loading: true, error: null };
    });
    const since = eventSeq;
    refreshesInFlight++;
    bumpTimelineEpoch(sessionId);
    const entry: { generation: number; promise: Promise<void> } = { generation: gen, promise: Promise.resolve() };
    initialLoads.set(sessionId, entry);
    const run = async () => {
      const api = options.api();
      const bookmark = readSessionBookmark(options.hostId, sessionId);
      let anchor: string | null = bookmark;
      let detail: SessionDetail;
      try {
        try {
          detail = await api.getSession(
            sessionId,
            bookmark ? { limit: TIMELINE_PAGE_SIZE, around: bookmark } : { limit: TIMELINE_PAGE_SIZE },
          );
        } catch (err) {
          if (bookmark && isBadRequest(err)) {
            clearSessionBookmark(options.hostId, sessionId);
            anchor = null;
            detail = await api.getSession(sessionId, { limit: TIMELINE_PAGE_SIZE });
          } else {
            throw err;
          }
        }
        if (gen !== generation || !current()) return;
        applyFullSessionLoad(sessionId, detail, anchor, since);
        replayEventsSince(since);
        if (current()) setLoads((l) => void (l[sessionId] = { loading: false, error: null }));
      } catch (err) {
        if (gen !== generation || !current()) return;
        const loadError = isUnauthorized(err) ? null : message(err);
        setLoads((l) => void (l[sessionId] = { loading: false, error: loadError }));
        fail(err);
      } finally {
        if (initialLoads.get(sessionId) === entry) initialLoads.delete(sessionId);
        if (--refreshesInFlight === 0) eventsDuringRefresh.length = 0;
      }
    };
    entry.promise = run();
    return entry.promise;
  }

  function reloadSession(sessionId: string): Promise<void> {
    return loadSession(sessionId, { force: true });
  }

  async function loadOlder(sessionId: string): Promise<void> {
    const page = state.timelinePages[sessionId];
    if (!page || page.loadingOlder || !page.olderOffset) return;
    const token = startRequest(olderRequests, sessionId);
    if (token === null) return;
    const offset = page.olderOffset;
    const gen = generation;
    const epoch = timelineEpoch(sessionId);
    update((s) => {
      const p = s.timelinePages[sessionId];
      if (p) {
        p.loadingOlder = true;
        p.olderError = null;
      }
    });
    const since = eventSeq;
    refreshesInFlight++;
    try {
      const detail = await options.api().getSession(sessionId, { limit: TIMELINE_PAGE_SIZE, before: offset });
      if (gen !== generation || epoch !== timelineEpoch(sessionId)) return;
      if (!state.timelinePages[sessionId]) return;
      update((s) => applyOlderTimelinePage(s, sessionId, detail));
      replayEventsSince(since);
    } catch (err) {
      if (gen !== generation || epoch !== timelineEpoch(sessionId)) return;
      const errMsg = isUnauthorized(err) ? null : message(err);
      update((s) => {
        const p = s.timelinePages[sessionId];
        if (p) {
          p.loadingOlder = false;
          p.olderError = errMsg;
        }
      });
      fail(err);
    } finally {
      finishRequest(olderRequests, sessionId, token);
      if (--refreshesInFlight === 0) eventsDuringRefresh.length = 0;
    }
  }

  async function loadNewer(sessionId: string): Promise<void> {
    const page = state.timelinePages[sessionId];
    if (!page || page.loadingNewer || !page.newerOffset) return;
    const token = startRequest(newerRequests, sessionId);
    if (token === null) return;
    const offset = page.newerOffset;
    const gen = generation;
    const epoch = timelineEpoch(sessionId);
    update((s) => {
      const p = s.timelinePages[sessionId];
      if (p) {
        p.loadingNewer = true;
        p.newerError = null;
      }
    });
    const since = eventSeq;
    refreshesInFlight++;
    try {
      const detail = await options.api().getSession(sessionId, { limit: TIMELINE_PAGE_SIZE, after: offset });
      if (gen !== generation || epoch !== timelineEpoch(sessionId)) return;
      if (!state.timelinePages[sessionId]) return;
      update((s) => applyNewerTimelinePage(s, sessionId, detail));
      if (sessionDetailPageOffsets(detail).newerOffset == null) flushDeferredTimeline(sessionId);
      replayEventsSince(since);
    } catch (err) {
      if (gen !== generation || epoch !== timelineEpoch(sessionId)) return;
      const errMsg = isUnauthorized(err) ? null : message(err);
      update((s) => {
        const p = s.timelinePages[sessionId];
        if (p) {
          p.loadingNewer = false;
          p.newerError = errMsg;
        }
      });
      fail(err);
    } finally {
      finishRequest(newerRequests, sessionId, token);
      if (--refreshesInFlight === 0) eventsDuringRefresh.length = 0;
    }
  }

  async function jumpToLatest(sessionId: string): Promise<void> {
    const gen = generation;
    const since = eventSeq;
    refreshesInFlight++;
    const epoch = bumpTimelineEpoch(sessionId);
    update((s) => {
      const p = s.timelinePages[sessionId];
      if (p) {
        p.loadingOlder = false;
        p.loadingNewer = false;
        p.olderError = null;
        p.newerError = null;
      }
    });
    try {
      const detail = await options.api().getSession(sessionId, { limit: TIMELINE_PAGE_SIZE });
      if (gen !== generation || epoch !== timelineEpoch(sessionId)) return;
      applyFullSessionLoad(sessionId, detail, null, since);
      replayEventsSince(since);
    } catch (err) {
      if (gen === generation) fail(err);
    } finally {
      if (--refreshesInFlight === 0) eventsDuringRefresh.length = 0;
    }
  }

  async function refreshSessionMetadata(sessionId: string): Promise<void> {
    const token = startRequest(metadataRequests, sessionId);
    if (token === null) return;
    const gen = generation;
    const since = eventSeq;
    refreshesInFlight++;
    try {
      const detail = await options.api().getSession(sessionId, { limit: 0 });
      if (gen !== generation) return;
      if (!state.loadedSessions[sessionId]) return;
      update((s) => {
        if (!s.loadedSessions[sessionId]) return;
        applySessionMetadata(s, detail);
      });
      replayEventsSince(since);
    } catch (err) {
      if (gen === generation) fail(err);
    } finally {
      finishRequest(metadataRequests, sessionId, token);
      if (--refreshesInFlight === 0) eventsDuringRefresh.length = 0;
    }
  }

  async function catchUpTail(sessionId: string, afterCursor: string | null): Promise<void> {
    const token = startRequest(catchUpRequests, sessionId);
    if (token === null) return;
    const gen = generation;
    const since = eventSeq;
    const epoch = bumpTimelineEpoch(sessionId);
    refreshesInFlight++;
    try {
      const api = options.api();
      let detail: SessionDetail | null = null;
      let fallbackLatest = afterCursor == null;
      if (afterCursor) {
        try {
          detail = await api.getSession(sessionId, { limit: TIMELINE_PAGE_SIZE, after: afterCursor });
        } catch (err) {
          if (!isBadRequest(err)) throw err;
          fallbackLatest = true;
        }
      }
      if (gen !== generation || epoch !== timelineEpoch(sessionId)) return;
      if (fallbackLatest || !detail) {
        detail = await api.getSession(sessionId, { limit: TIMELINE_PAGE_SIZE });
        if (gen !== generation || epoch !== timelineEpoch(sessionId)) return;
      }
      if (!state.timelinePages[sessionId] || !state.loadedSessions[sessionId]) return;
      const loaded = detail;
      update((s) => {
        if (!s.timelinePages[sessionId]) return;
        applySessionMetadata(s, loaded);
        if (fallbackLatest) mergeLatestTimelinePage(s, sessionId, loaded);
        else applyNewerTimelinePage(s, sessionId, loaded);
      });
      if (sessionDetailPageOffsets(loaded).newerOffset == null) flushDeferredTimeline(sessionId);
      replayEventsSince(since);
    } catch (err) {
      if (gen === generation) fail(err);
    } finally {
      finishRequest(catchUpRequests, sessionId, token);
      if (--refreshesInFlight === 0) eventsDuringRefresh.length = 0;
    }
  }

  /** A watcher reconnect refresh: keep loaded history/window and only fetch what is missing. */
  function refreshWatchedSession(sessionId: string): void {
    if (initialLoads.has(sessionId) || olderRequests.has(sessionId) || newerRequests.has(sessionId)) return;
    if (!state.loadedSessions[sessionId] || !state.timelinePages[sessionId]) {
      void loadSession(sessionId);
      return;
    }
    const page = state.timelinePages[sessionId]!;
    if (page.newerOffset != null) {
      void refreshSessionMetadata(sessionId);
      return;
    }
    const items = state.timelines[sessionId] ?? [];
    const last = items[items.length - 1];
    void catchUpTail(sessionId, last ? timelineItemCursor(last) : null);
  }

  function loadRoom(roomId: string): Promise<void> {
    return guarded(
      () => options.api().getRoom(roomId),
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
        options.onNotification?.({
          ...notification,
          hostId: options.hostId,
          hostName: options.hostName(),
        });
        return;
      }
    }
  }

  function applyEvent(event: DaemonEvent): void {
    eventSeq++;
    if (refreshesInFlight > 0) eventsDuringRefresh.push({ seq: eventSeq, event });
    if (isTimelineEvent(event)) {
      const sid = event.session_id;
      if (isTimelineGap(state, sid) && !timelineEventMatchesLoaded(state, sid, event)) {
        enqueueDeferredTimeline(sid, eventSeq, event);
      }
    }
    if (event.type === "session_removed") deferredTimeline.delete(event.session_id);
    let effects: DaemonEffect[] = [];
    setState((draft) => {
      effects = reduceDaemonEvent(draft, event);
    });
    for (const effect of effects) runEffect(effect);
    options.onEvent?.(event, options.hostId);
  }

  function reset(): void {
    generation++;
    setEventStream("connecting");
    setAuthRequired(false);
    setError(null);
    update(resetDaemonState);
    setLoads(() => ({}));
    watchedSessions.clear();
    watchedRooms.clear();
    sessionLoadSeq.clear();
    initialLoads.clear();
    olderRequests.clear();
    newerRequests.clear();
    metadataRequests.clear();
    catchUpRequests.clear();
    timelineEpochs.clear();
    deferredTimeline.clear();
  }

  return {
    hostId: options.hostId,
    hostName: options.hostName,
    state,
    update,
    eventStream,
    setEventStream,
    authRequired,
    setAuthRequired,
    error,
    setError,
    protocol,
    approvals,
    elicitations,
    approvalCount,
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
    reloadSession,
    loadOlder,
    loadNewer,
    jumpToLatest,
    loadRoom,
    resolveApprovalLocally,
    sessionLoad: (sessionId: string): SessionLoadState | undefined => loads[sessionId],
    watchSession: (sessionId: string) => watch(watchedSessions, sessionId, loadSession),
    watchRoom: (roomId: string) => watch(watchedRooms, roomId, loadRoom),
    applyEvent,
    reset,
    reportError: fail,
  };
}

export type HostStore = ReturnType<typeof createHostStore>;

export function createDaemonStore(conn: DaemonConnection, options: DaemonStoreOptions = {}) {
  const [remotes, setRemotes] = createSignal<RemoteHostStatus[]>([]);
  const [epoch, setEpoch] = createSignal(0);
  const remoteMap = new Map<string, HostStore>();
  const [remoteVersion, setRemoteVersion] = createSignal(0);
  const bumpRemotes = () => setRemoteVersion((v) => v + 1);
  const [remoteConnecting, setRemoteConnecting] = createSignal<Record<string, boolean>>({});
  const [remoteErrors, setRemoteErrors] = createSignal<Record<string, string | null>>({});

  const eventListeners = new Set<(event: DaemonEvent, hostId: string) => void>();
  const dispatchEvent = (event: DaemonEvent, hostId: string) => {
    for (const listener of eventListeners) listener(event, hostId);
  };

  const hostName = (hostId?: string | null): string => {
    const id = normalizeHostId(hostId);
    if (id === LOCAL_HOST_ID) return LOCAL_HOST_NAME;
    return remotes().find((r) => r.id === id)?.name ?? id;
  };

  const localStore = createHostStore({
    hostId: LOCAL_HOST_ID,
    hostName: () => conn.activeHost().name,
    api: () => conn.api,
    isLocal: () => conn.isLocal(),
    onError: options.onError,
    onNotification: options.onNotification,
    onEvent: dispatchEvent,
  });

  function hostStore(hostId?: string | null): HostStore | null {
    const id = normalizeHostId(hostId);
    if (id === LOCAL_HOST_ID) return localStore;
    remoteVersion();
    return remoteMap.get(id) ?? null;
  }

  function stateFor(hostId?: string | null): DaemonState {
    return hostStore(hostId)?.state ?? EMPTY_DAEMON_STATE;
  }

  function apiFor(hostId?: string | null): DaemonApi {
    return isLocalHost(hostId) ? conn.api : conn.hostApi(hostId);
  }

  function clientFor(hostId?: string | null) {
    return isLocalHost(hostId) ? conn.client : conn.hostClient(hostId);
  }

  function attachRemoteHost(target: HostTarget): HostStore {
    const id = normalizeHostId(target.id);
    if (id === LOCAL_HOST_ID) return localStore;
    conn.registerHost(target);
    const existing = remoteMap.get(id);
    if (existing) {
      setRemoteErrors((prev) => ({ ...prev, [id]: null }));
      return existing;
    }
    const store = createHostStore({
      hostId: id,
      hostName: () => remotes().find((r) => r.id === id)?.name ?? target.name,
      api: () => conn.hostApi(id),
      isLocal: () => false,
      onError: options.onError,
      onNotification: options.onNotification,
      onEvent: dispatchEvent,
    });
    remoteMap.set(id, store);
    bumpRemotes();
    setRemoteErrors((prev) => ({ ...prev, [id]: null }));
    return store;
  }

  function detachRemoteHost(hostId: string): void {
    const id = normalizeHostId(hostId);
    if (id === LOCAL_HOST_ID) return;
    const existing = remoteMap.get(id);
    if (existing) {
      existing.reset();
      remoteMap.delete(id);
      bumpRemotes();
    }
    conn.unregisterHost(id);
  }

  function setRemoteConnectingState(hostId: string, connecting: boolean): void {
    const id = normalizeHostId(hostId);
    setRemoteConnecting((prev) => (prev[id] === connecting ? prev : { ...prev, [id]: connecting }));
  }

  function setRemoteErrorState(hostId: string, error: string | null): void {
    const id = normalizeHostId(hostId);
    setRemoteErrors((prev) => (prev[id] === error ? prev : { ...prev, [id]: error }));
  }

  const orderedHostStores = createMemo<Array<{ id: string; name: string; store: HostStore }>>(() => {
    remoteVersion();
    const list: Array<{ id: string; name: string; store: HostStore }> = [
      { id: LOCAL_HOST_ID, name: LOCAL_HOST_NAME, store: localStore },
    ];
    const seen = new Set<string>([LOCAL_HOST_ID]);
    for (const r of remotes()) {
      const rs = remoteMap.get(r.id);
      if (rs) {
        list.push({ id: r.id, name: r.name, store: rs });
        seen.add(r.id);
      }
    }
    // Include any attached remote store not yet reflected in `remotes()` (e.g. in tests).
    for (const [id, rs] of remoteMap.entries()) {
      if (!seen.has(id)) list.push({ id, name: rs.hostName(), store: rs });
    }
    return list;
  });

  const hosts = createMemo<HostDescriptor[]>(() => {
    remoteVersion();
    const localConnState: HostConnectionState = localStore.authRequired()
      ? "unauthorized"
      : localStore.eventStream();
    const list: HostDescriptor[] = [
      {
        id: LOCAL_HOST_ID,
        name: LOCAL_HOST_NAME,
        isLocal: true,
        autoConnect: true,
        connectionState: localConnState,
        error: localStore.error(),
        loaded: localStore.state.loaded,
        status: localStore.state.status,
        effectiveUrl: conn.localTarget().baseUrl || null,
        sshTarget: null,
      },
    ];
    const connectingMap = remoteConnecting();
    const errorMap = remoteErrors();
    for (const r of remotes()) {
      const rs = remoteMap.get(r.id);
      let connectionState: HostConnectionState;
      if (connectingMap[r.id]) {
        connectionState = "connecting";
      } else if (rs) {
        if (rs.authRequired()) connectionState = "unauthorized";
        else if (rs.eventStream() === "open") connectionState = "open";
        else if (rs.eventStream() === "connecting") connectionState = "connecting";
        else connectionState = "offline";
      } else if (errorMap[r.id]) {
        connectionState = "error";
      } else if (r.connected) {
        connectionState = "connecting";
      } else {
        connectionState = "disconnected";
      }
      list.push({
        id: r.id,
        name: r.name,
        isLocal: false,
        transport: r.transport,
        autoConnect: r.auto_connect !== false,
        connectionState,
        error: errorMap[r.id] ?? rs?.error() ?? r.error ?? null,
        loaded: rs?.state.loaded ?? false,
        status: rs?.state.status ?? null,
        effectiveUrl: r.effective_url ?? null,
        sshTarget: r.ssh_target ?? null,
        remotePort: r.remote_port,
        localTunnelPort: r.local_tunnel_port ?? null,
        hasToken: r.has_token,
      });
    }
    return list;
  });

  const hasRemotes = createMemo(() => {
    remoteVersion();
    return remotes().length > 0 || remoteMap.size > 0;
  });

  const allSessions = createMemo<WithHost<SessionSummary>[]>(() => {
    const out: WithHost<SessionSummary>[] = [];
    for (const { id, name, store } of orderedHostStores()) {
      for (const s of store.state.sessions) out.push(withHost(s, id, name));
    }
    return out;
  });

  const allRooms = createMemo<WithHost<RoomSummary>[]>(() => {
    const out: WithHost<RoomSummary>[] = [];
    for (const { id, name, store } of orderedHostStores()) {
      for (const r of store.state.rooms) out.push(withHost(r, id, name));
    }
    return out;
  });

  const allProjects = createMemo<WithHost<ProjectSummary>[]>(() => {
    const out: WithHost<ProjectSummary>[] = [];
    for (const { id, name, store } of orderedHostStores()) {
      for (const p of store.state.projects) out.push(withHost(p, id, name));
    }
    return out;
  });

  const allHostApprovals = createMemo<WithHost<PendingApproval>[]>(() => {
    const out: WithHost<PendingApproval>[] = [];
    for (const { id, name, store } of orderedHostStores()) {
      for (const a of store.approvals()) out.push(withHost(a, id, name));
    }
    out.sort((a, b) => a.created_at_ms - b.created_at_ms);
    return out;
  });

  const allHostElicitations = createMemo<WithHost<PendingElicitation>[]>(() => {
    const out: WithHost<PendingElicitation>[] = [];
    for (const { id, name, store } of orderedHostStores()) {
      for (const e of store.elicitations()) out.push(withHost(e, id, name));
    }
    out.sort((a, b) => a.created_at_ms - b.created_at_ms);
    return out;
  });

  const allPrs = createMemo<WithHost<PrListEntry>[]>(() => {
    const out: WithHost<PrListEntry>[] = [];
    for (const { id, name, store } of orderedHostStores()) {
      for (const pr of store.state.prs) out.push(withHost(pr, id, name));
    }
    return out;
  });

  const allRoutines = createMemo<WithHost<RoutineListEntry>[]>(() => {
    const out: WithHost<RoutineListEntry>[] = [];
    for (const { id, name, store } of orderedHostStores()) {
      for (const rt of store.state.routines) out.push(withHost(rt, id, name));
    }
    return out;
  });

  const allArtifacts = createMemo<WithHost<ArtifactSummary>[]>(() => {
    const out: WithHost<ArtifactSummary>[] = [];
    for (const { id, name, store } of orderedHostStores()) {
      for (const a of store.state.artifacts) out.push(withHost(a, id, name));
    }
    return out;
  });

  const allArtifactsTotalBytes = createMemo<number>(() => {
    let total = 0;
    for (const { store } of orderedHostStores()) total += store.state.artifactsTotalBytes;
    return total;
  });

  const allTerminals = createMemo<WithHost<TerminalSummary>[]>(() => {
    const out: WithHost<TerminalSummary>[] = [];
    for (const { id, name, store } of orderedHostStores()) {
      for (const t of store.state.terminals) out.push(withHost(t, id, name));
    }
    return out;
  });

  const approvalCount = createMemo<number>(() => {
    let total = 0;
    for (const { store } of orderedHostStores()) total += store.approvalCount();
    return total;
  });

  async function refreshRemotes(): Promise<RemoteHostStatus[]> {
    try {
      const list = await conn.localApi.listRemotes();
      setRemotes(list);
      return list;
    } catch {
      // Older daemons have no remotes endpoint.
      return remotes();
    }
  }

  async function forTargetOrAll(
    hostId: string | undefined,
    fn: (store: HostStore) => Promise<void>,
  ): Promise<void> {
    if (hostId !== undefined) {
      const target = hostStore(hostId);
      if (target) await fn(target);
      return;
    }
    await Promise.all([localStore, ...remoteMap.values()].map((store) => fn(store)));
  }

  function setActiveHost(host: HostTarget): void {
    conn.setActiveHost(host);
    localStore.reset();
  }

  return {
    /** Local daemon's state (preserved for single-host callers and tests). */
    state: localStore.state,
    localStore,
    hosts,
    hasRemotes,
    hostStore,
    stateFor,
    hostName,
    apiFor,
    clientFor,
    attachRemoteHost,
    detachRemoteHost,
    setRemoteConnectingState,
    setRemoteErrorState,
    update: (fn: (draft: DaemonState) => void, hostId?: string) => {
      hostStore(hostId)?.update(fn);
    },
    remotes,
    /** For a remotes UI that already fetched the new list. */
    setRemotes: (list: RemoteHostStatus[]) => void setRemotes(list),
    refreshRemotes,
    eventStream: localStore.eventStream,
    setEventStream: localStore.setEventStream,
    authRequired: localStore.authRequired,
    setAuthRequired: localStore.setAuthRequired,
    protocol: localStore.protocol,
    /** Aggregated records across local + all connected remote hosts. */
    allSessions,
    allRooms,
    allProjects,
    approvals: allHostApprovals,
    elicitations: allHostElicitations,
    allPrs,
    allRoutines,
    allArtifacts,
    allArtifactsTotalBytes,
    allTerminals,
    approvalCount,
    activeHost: conn.activeHost as Accessor<HostTarget>,
    setActiveHost,
    /** Bumping it reopens the local event stream and refetches everything. */
    epoch,
    reconnect: () => setEpoch((n) => n + 1),
    refreshAll: (hostId?: string) => forTargetOrAll(hostId, (s) => s.refreshAll()),
    refreshStatus: (hostId?: string) => forTargetOrAll(hostId, (s) => s.refreshStatus()),
    refreshSessions: (hostId?: string) => forTargetOrAll(hostId, (s) => s.refreshSessions()),
    refreshPrs: (hostId?: string) => forTargetOrAll(hostId, (s) => s.refreshPrs()),
    refreshArtifacts: (hostId?: string) => forTargetOrAll(hostId, (s) => s.refreshArtifacts()),
    refreshProjects: (hostId?: string) => forTargetOrAll(hostId, (s) => s.refreshProjects()),
    refreshRoutines: (hostId?: string) => forTargetOrAll(hostId, (s) => s.refreshRoutines()),
    refreshRepos: (hostId?: string) => forTargetOrAll(hostId, (s) => s.refreshRepos()),
    refreshBots: (hostId?: string) => forTargetOrAll(hostId, (s) => s.refreshBots()),
    refreshRooms: (hostId?: string) => forTargetOrAll(hostId, (s) => s.refreshRooms()),
    refreshTerminals: (hostId?: string) => forTargetOrAll(hostId, (s) => s.refreshTerminals()),
    refreshAgentCatalogs: (hostId?: string) => forTargetOrAll(hostId, (s) => s.refreshAgentCatalogs()),
    loadSession: (sessionId: string, loadOptions?: { force?: boolean }, hostId?: string) =>
      hostStore(hostId)?.loadSession(sessionId, loadOptions) ?? Promise.resolve(),
    reloadSession: (sessionId: string, hostId?: string) =>
      hostStore(hostId)?.reloadSession(sessionId) ?? Promise.resolve(),
    loadOlder: (sessionId: string, hostId?: string) =>
      hostStore(hostId)?.loadOlder(sessionId) ?? Promise.resolve(),
    loadNewer: (sessionId: string, hostId?: string) =>
      hostStore(hostId)?.loadNewer(sessionId) ?? Promise.resolve(),
    jumpToLatest: (sessionId: string, hostId?: string) =>
      hostStore(hostId)?.jumpToLatest(sessionId) ?? Promise.resolve(),
    loadRoom: (roomId: string, hostId?: string) =>
      hostStore(hostId)?.loadRoom(roomId) ?? Promise.resolve(),
    resolveApprovalLocally: (sessionId: string, requestId: string, optionId: string | null, hostId?: string) =>
      hostStore(hostId)?.resolveApprovalLocally(sessionId, requestId, optionId),
    sessionLoad: (sessionId: string, hostId?: string): SessionLoadState | undefined =>
      hostStore(hostId)?.sessionLoad(sessionId),
    /** Keeps a session's detail loaded (and reloaded on reconnect) until the returned function runs. */
    watchSession: (sessionId: string, hostId?: string) =>
      hostStore(hostId)?.watchSession(sessionId) ?? (() => {}),
    watchRoom: (roomId: string, hostId?: string) =>
      hostStore(hostId)?.watchRoom(roomId) ?? (() => {}),
    applyEvent: (event: DaemonEvent, hostId?: string) => {
      hostStore(hostId)?.applyEvent(event);
    },
    /** Sees every event after the store has applied it (e.g. to drop a selection that was removed). */
    onEvent(listener: (event: DaemonEvent, hostId: string) => void): () => void {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    reportError: (err: unknown, hostId?: string) => {
      (hostStore(hostId) ?? localStore).reportError(err);
    },
  };
}

export type DaemonStore = ReturnType<typeof createDaemonStore>;
