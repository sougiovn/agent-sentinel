import { createMemo, createSignal, createStore, type Accessor } from "solid-js";
import { TIMELINE_PAGE_SIZE, timelineItemCursor } from "../lib/timeline";
import { clearSessionBookmark, readSessionBookmark } from "../lib/session-bookmarks";
import { DaemonError, isUnauthorized, isUnreachable } from "./client";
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
  SessionDetail,
  TimelineItem,
} from "./generated/protocol";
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

  async function refreshRemotes(): Promise<void> {
    try {
      setRemotes(await conn.localApi.listRemotes());
    } catch {
      // Older daemons have no remotes endpoint.
    }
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
    // A detail response is built before it lands. Keep events arriving meanwhile so a resolution
    // that beats the response is re-applied instead of being undone by its stale copy.
    refreshesInFlight++;
    bumpTimelineEpoch(sessionId);
    const entry: { generation: number; promise: Promise<void> } = { generation: gen, promise: Promise.resolve() };
    initialLoads.set(sessionId, entry);
    const run = async () => {
      const hostId = conn.activeHost().id;
      const bookmark = readSessionBookmark(hostId, sessionId);
      let anchor: string | null = bookmark;
      let detail: SessionDetail;
      try {
        try {
          detail = await conn.api.getSession(
            sessionId,
            bookmark ? { limit: TIMELINE_PAGE_SIZE, around: bookmark } : { limit: TIMELINE_PAGE_SIZE },
          );
        } catch (err) {
          if (bookmark && isBadRequest(err)) {
            clearSessionBookmark(hostId, sessionId);
            anchor = null;
            detail = await conn.api.getSession(sessionId, { limit: TIMELINE_PAGE_SIZE });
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
        const error = isUnauthorized(err) ? null : message(err);
        setLoads((l) => void (l[sessionId] = { loading: false, error }));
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
      const detail = await conn.api.getSession(sessionId, { limit: TIMELINE_PAGE_SIZE, before: offset });
      if (gen !== generation || epoch !== timelineEpoch(sessionId)) return;
      if (!state.timelinePages[sessionId]) return;
      update((s) => applyOlderTimelinePage(s, sessionId, detail));
      replayEventsSince(since);
    } catch (err) {
      if (gen !== generation || epoch !== timelineEpoch(sessionId)) return;
      const error = isUnauthorized(err) ? null : message(err);
      update((s) => {
        const p = s.timelinePages[sessionId];
        if (p) {
          p.loadingOlder = false;
          p.olderError = error;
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
      const detail = await conn.api.getSession(sessionId, { limit: TIMELINE_PAGE_SIZE, after: offset });
      if (gen !== generation || epoch !== timelineEpoch(sessionId)) return;
      if (!state.timelinePages[sessionId]) return;
      update((s) => applyNewerTimelinePage(s, sessionId, detail));
      if (sessionDetailPageOffsets(detail).newerOffset == null) flushDeferredTimeline(sessionId);
      replayEventsSince(since);
    } catch (err) {
      if (gen !== generation || epoch !== timelineEpoch(sessionId)) return;
      const error = isUnauthorized(err) ? null : message(err);
      update((s) => {
        const p = s.timelinePages[sessionId];
        if (p) {
          p.loadingNewer = false;
          p.newerError = error;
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
      const detail = await conn.api.getSession(sessionId, { limit: TIMELINE_PAGE_SIZE });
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
      const detail = await conn.api.getSession(sessionId, { limit: 0 });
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
      let detail: SessionDetail | null = null;
      let fallbackLatest = afterCursor == null;
      if (afterCursor) {
        try {
          detail = await conn.api.getSession(sessionId, { limit: TIMELINE_PAGE_SIZE, after: afterCursor });
        } catch (err) {
          if (!isBadRequest(err)) throw err;
          fallbackLatest = true;
        }
      }
      if (gen !== generation || epoch !== timelineEpoch(sessionId)) return;
      if (fallbackLatest || !detail) {
        detail = await conn.api.getSession(sessionId, { limit: TIMELINE_PAGE_SIZE });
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
    reloadSession,
    loadOlder,
    loadNewer,
    jumpToLatest,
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
