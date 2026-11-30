import {
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  createStore,
  onSettled,
} from "solid-js";
import {
  ApiError,
  api,
  isUnauthorizedError,
  setActiveHost,
  setLocalToken,
  setOnUnauthorized,
  wsUrl,
  type ActiveHostTarget,
} from "./lib/api";
import { isIosDevice, isStandalonePwa, registerServiceWorker } from "./lib/push";
import type {
  BotProfile,
  DaemonEvent,
  DaemonStatus,
  MobileTab,
  MoreSection,
  PendingApproval,
  PrListEntry,
  QueuedPrompt,
  RemoteHostStatus,
  RepoView,
  RoomDetail,
  RoomSummary,
  RoutineListEntry,
  RuntimeKind,
  SessionSummary,
  TerminalSummary,
  TicketRow,
  TimelineItem,
} from "./lib/types";
import { BotsManagerSheet } from "./components/BotsManagerSheet";
import { MobileTerminalPane } from "./components/MobileTerminalPane";
import { NewSessionSheet } from "./components/NewSessionSheet";
import { RoomChatView, type LiveRoomBotStream } from "./components/RoomChatView";
import { SessionChatView, type ChatSegment } from "./components/SessionChatView";
import { SwipeBackView } from "./components/ui/SwipeBackView";
import { INPUT_CLS, UiButton } from "./components/ui/primitives";
import { ApprovalsTab } from "./views/ApprovalsTab";
import { MoreTab } from "./views/MoreTab";
import { PrsTab } from "./views/PrsTab";
import { SessionsTab } from "./views/SessionsTab";

export function App() {
  const [activeTab, setActiveTab] = createSignal<MobileTab>("sessions");
  const [moreSection, setMoreSection] = createSignal<MoreSection>("menu");
  const [selectedPrId, setSelectedPrId] = createSignal<string | null>(null);
  const [activeSessionId, setActiveSessionId] = createSignal<string | null>(null);
  const [activeRoomId, setActiveRoomId] = createSignal<string | null>(null);
  const [activeSessionSegment, setActiveSessionSegment] = createSignal<ChatSegment>("chat");
  const [activeRoomSegment, setActiveRoomSegment] = createSignal<ChatSegment>("chat");
  const [activeSessionLoading, setActiveSessionLoading] = createSignal(false);
  const [activeSessionLoadError, setActiveSessionLoadError] = createSignal<string | null>(null);
  const [fullscreenTerminal, setFullscreenTerminal] = createSignal<TerminalSummary | null>(null);
  const [botsManagerOpen, setBotsManagerOpen] = createSignal(false);
  const [roomStreams, setRoomStreams] = createSignal<Record<string, LiveRoomBotStream | null>>({});

  const [daemonStatus, setDaemonStatus] = createSignal<DaemonStatus | null>(null);
  const [wsConnected, setWsConnected] = createSignal(false);
  const [authRequired, setAuthRequired] = createSignal(false);
  const [authTokenDraft, setAuthTokenDraft] = createSignal("");
  const [authSubmitting, setAuthSubmitting] = createSignal(false);
  const [errorBanner, setErrorBanner] = createSignal<string | null>(null);

  const [activeHostId, setActiveHostId] = createSignal<string>("local");
  const [activeHostName, setActiveHostName] = createSignal<string>("Local");
  const [remotes, setRemotes] = createSignal<RemoteHostStatus[]>([]);
  const [connectionEpoch, setConnectionEpoch] = createSignal(0);

  // New Session Sheet
  const [newSessionOpen, setNewSessionOpen] = createSignal(false);
  const [newSessionCwd, setNewSessionCwd] = createSignal<string | undefined>(undefined);
  const [newSessionRuntime, setNewSessionRuntime] = createSignal<RuntimeKind | undefined>(
    undefined,
  );

  const [store, setStore] = createStore<{
    sessions: SessionSummary[];
    bots: BotProfile[];
    rooms: RoomSummary[];
    roomDetails: Record<string, RoomDetail>;
    terminals: TerminalSummary[];
    timelines: Record<string, TimelineItem[]>;
    loadedSessions: Record<string, boolean>;
    approvals: Record<string, PendingApproval[]>;
    queues: Record<string, QueuedPrompt[]>;
    prs: PrListEntry[];
    tickets: TicketRow[];
    routines: RoutineListEntry[];
    repoView: RepoView | null;
  }>({
    sessions: [],
    bots: [],
    rooms: [],
    roomDetails: {},
    terminals: [],
    timelines: {},
    loadedSessions: {},
    approvals: {},
    queues: {},
    prs: [],
    tickets: [],
    routines: [],
    repoView: null,
  });

  let errorTimer: number | null = null;
  let forceReconnectWs: (() => void) | null = null;
  let sessionLoadSeq = 0;
  let ignoreNextPopstate = false;
  let baseLayerEl: HTMLDivElement | undefined;
  let scrimEl: HTMLDivElement | undefined;

  type HistoryViewKind = "session" | "room" | "terminal" | "more_section" | "pr_detail";

  function pushHistoryView(kind: HistoryViewKind) {
    try {
      const current = window.history.state as { sentinelNav?: HistoryViewKind } | null;
      if (current?.sentinelNav === kind) return;
      window.history.pushState({ sentinelNav: kind }, "");
    } catch {
      // Ignore history API errors in restricted contexts
    }
  }

  function popHistoryIfMatches(kind: HistoryViewKind) {
    try {
      const current = window.history.state as { sentinelNav?: HistoryViewKind } | null;
      if (current?.sentinelNav === kind) {
        ignoreNextPopstate = true;
        window.history.back();
      }
    } catch {
      // Ignore history API errors
    }
  }

  function openSession(sid: string, targetTab?: MobileTab) {
    if (targetTab) setActiveTab(targetTab);
    setActiveRoomId(null);
    if (activeSessionId() !== sid) {
      pushHistoryView("session");
    }
    setActiveSessionId(sid);
  }

  function closeActiveSession() {
    setActiveSessionId(null);
    popHistoryIfMatches("session");
  }

  function openRoom(rid: string, targetTab?: MobileTab) {
    if (targetTab) setActiveTab(targetTab);
    setActiveSessionId(null);
    if (activeRoomId() !== rid) {
      pushHistoryView("room");
    }
    setActiveRoomId(rid);
  }

  function closeActiveRoom() {
    setActiveRoomId(null);
    popHistoryIfMatches("room");
  }

  function openFullscreenTerminal(term: TerminalSummary) {
    pushHistoryView("terminal");
    setFullscreenTerminal(term);
  }

  function closeFullscreenTerminal() {
    setFullscreenTerminal(null);
    popHistoryIfMatches("terminal");
  }

  function navigateMoreSection(section: MoreSection) {
    const prev = moreSection();
    if (section !== "menu" && prev === "menu") {
      pushHistoryView("more_section");
    } else if (section === "menu" && prev !== "menu") {
      popHistoryIfMatches("more_section");
    }
    setMoreSection(section);
  }

  function navigatePrDetail(prId: string | null) {
    const prev = selectedPrId();
    if (prId && !prev) {
      pushHistoryView("pr_detail");
    } else if (!prId && prev) {
      popHistoryIfMatches("pr_detail");
    }
    setSelectedPrId(prId);
  }

  function updateBackdropDrag(progress: number | null) {
    if (!baseLayerEl || !scrimEl) return;
    if (progress === null) {
      baseLayerEl.style.transition = "";
      baseLayerEl.style.transform = "";
      scrimEl.style.transition = "";
      scrimEl.style.opacity = "";
      return;
    }
    const clamped = Math.max(0, Math.min(1, progress));
    const isSnapping = clamped === 0 || clamped === 1;
    const parallaxX = -20 * (1 - clamped);
    baseLayerEl.style.transition = isSnapping
      ? "transform 200ms cubic-bezier(0.22, 1, 0.36, 1)"
      : "none";
    baseLayerEl.style.transform = `translate3d(${parallaxX}%, 0, 0)`;
    scrimEl.style.transition = isSnapping
      ? "opacity 200ms cubic-bezier(0.22, 1, 0.36, 1)"
      : "none";
    scrimEl.style.opacity = String(1 - clamped);
  }

  function showError(msg: string) {
    setErrorBanner(msg);
    if (errorTimer !== null) window.clearTimeout(errorTimer);
    errorTimer = window.setTimeout(() => setErrorBanner(null), 5000);
  }

  const activeSession = createMemo(
    () => store.sessions.find((s) => s.id === activeSessionId()) ?? null,
  );

  const activeRoom = createMemo(
    () => store.rooms.find((r) => r.id === activeRoomId()) ?? null,
  );

  const activeRoomDetail = createMemo(() => {
    const rid = activeRoomId();
    return rid ? (store.roomDetails[rid] ?? null) : null;
  });

  const activeRoomLiveStream = createMemo(() => {
    const rid = activeRoomId();
    return rid ? (roomStreams()[rid] ?? null) : null;
  });

  const hasFullscreenOverlay = createMemo(
    () => Boolean(fullscreenTerminal() || activeSession() || activeRoom()),
  );

  const activeTimeline = createMemo(() => {
    const sid = activeSessionId();
    return sid ? (store.timelines[sid] ?? []) : [];
  });

  const isActiveSessionLoading = createMemo(() => {
    const sid = activeSessionId();
    if (!sid) return false;
    if (activeSessionLoadError()) return false;
    return activeSessionLoading() || !store.loadedSessions[sid];
  });

  const activeApprovals = createMemo(() => {
    const sid = activeSessionId();
    return sid ? (store.approvals[sid] ?? []) : [];
  });

  const activeQueue = createMemo(() => {
    const sid = activeSessionId();
    return sid ? (store.queues[sid] ?? []) : [];
  });

  const linkedPrForActiveSession = createMemo(() => {
    const sid = activeSessionId();
    if (!sid) return null;
    return store.prs.find((p) => p.session_id === sid)?.id ?? null;
  });

  const allPendingApprovals = createMemo(() => {
    const list: PendingApproval[] = [];
    for (const arr of Object.values(store.approvals)) {
      if (arr) list.push(...arr);
    }
    list.sort((a, b) => a.created_at_ms - b.created_at_ms);
    return list;
  });

  const approvalsCountBySession = createMemo(() => {
    const map: Record<string, number> = {};
    for (const [sid, arr] of Object.entries(store.approvals)) {
      map[sid] = arr?.length ?? 0;
    }
    return map;
  });

  const totalPendingApprovals = createMemo(() =>
    Math.max(
      allPendingApprovals().length,
      store.sessions.reduce((acc, s) => acc + s.pending_approvals, 0),
    ),
  );

  async function refreshStatus() {
    try {
      const st = await api.status();
      setDaemonStatus(st);
      setAuthRequired(false);
    } catch (err) {
      if (isUnauthorizedError(err)) {
        setAuthRequired(true);
        return;
      }
      showError(err instanceof Error ? err.message : String(err));
    }
  }

  async function refreshPrs() {
    try {
      const prs = await api.listPrs();
      setStore((s) => {
        s.prs = prs;
      });
    } catch (err) {
      if (!isUnauthorizedError(err)) showError(err instanceof Error ? err.message : String(err));
    }
  }

  async function refreshTickets() {
    try {
      const tickets = await api.listTickets();
      setStore((s) => {
        s.tickets = tickets;
      });
    } catch (err) {
      if (!isUnauthorizedError(err)) showError(err instanceof Error ? err.message : String(err));
    }
  }

  async function refreshRoutines() {
    try {
      const routines = await api.listRoutines();
      setStore((s) => {
        s.routines = routines;
      });
    } catch (err) {
      if (!isUnauthorizedError(err)) showError(err instanceof Error ? err.message : String(err));
    }
  }

  async function refreshRepos() {
    try {
      const repoView = await api.listRepos();
      setStore((s) => {
        s.repoView = repoView;
      });
    } catch (err) {
      if (!isUnauthorizedError(err)) showError(err instanceof Error ? err.message : String(err));
    }
  }

  async function refreshRemotes() {
    try {
      const list = await api.listRemotes();
      setRemotes(list);
    } catch {
      // Ignore if remotes endpoint unavailable
    }
  }

  async function refreshActiveSessionDetail(sid: string) {
    const seq = ++sessionLoadSeq;
    if (activeSessionId() === sid) {
      setActiveSessionLoading(true);
      setActiveSessionLoadError(null);
    }
    try {
      const detail = await api.getSession(sid);
      setStore((s) => {
        const idx = s.sessions.findIndex((x) => x.id === detail.session.id);
        if (idx >= 0) s.sessions[idx] = detail.session;
        else s.sessions.push(detail.session);
        s.timelines[sid] = detail.timeline;
        s.loadedSessions[sid] = true;
        s.approvals[sid] = detail.approvals;
        s.queues[sid] = detail.queued_prompts ?? [];
      });
      if (seq === sessionLoadSeq && activeSessionId() === sid) {
        setActiveSessionLoadError(null);
        setActiveSessionLoading(false);
      }
    } catch (err) {
      if (seq === sessionLoadSeq && activeSessionId() === sid) {
        setActiveSessionLoading(false);
      }
      if (isUnauthorizedError(err)) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (seq === sessionLoadSeq && activeSessionId() === sid) {
        setActiveSessionLoadError(msg);
      }
      showError(msg);
    }
  }

  async function handleDeleteSession(
    sessionId: string,
    opts?: { cleanupWorktree?: boolean },
  ): Promise<void> {
    if (opts?.cleanupWorktree) {
      try {
        await api.cleanupWorktree(sessionId);
      } catch {
        // Best effort: never block deleting an invalid/broken session on worktree cleanup
      }
    }
    try {
      await api.deleteSession(sessionId);
    } catch (err) {
      // If the session is already gone on the daemon (404), still remove it from local state
      if (!(err instanceof ApiError && err.status === 404)) {
        const msg = err instanceof Error ? err.message : String(err);
        showError(msg);
        throw err;
      }
    }
    setStore((s) => {
      s.sessions = s.sessions.filter((x) => x.id !== sessionId);
      delete s.timelines[sessionId];
      delete s.loadedSessions[sessionId];
      delete s.approvals[sessionId];
      delete s.queues[sessionId];
    });
    if (activeSessionId() === sessionId) {
      setActiveSessionLoading(false);
      setActiveSessionLoadError(null);
      closeActiveSession();
    }
  }

  async function refreshBots() {
    try {
      const bots = await api.listBots();
      setStore((s) => {
        s.bots = bots;
      });
    } catch (err) {
      if (!isUnauthorizedError(err)) showError(err instanceof Error ? err.message : String(err));
    }
  }

  async function refreshRooms() {
    try {
      const rooms = await api.listRooms();
      setStore((s) => {
        s.rooms = rooms;
      });
    } catch (err) {
      if (!isUnauthorizedError(err)) showError(err instanceof Error ? err.message : String(err));
    }
  }

  async function refreshActiveRoomDetail(rid: string) {
    try {
      const detail = await api.getRoom(rid);
      setStore((s) => {
        const idx = s.rooms.findIndex((r) => r.id === detail.room.id);
        if (idx >= 0) s.rooms[idx] = detail.room;
        else s.rooms.unshift(detail.room);
        s.roomDetails[rid] = detail;
      });
    } catch (err) {
      if (!isUnauthorizedError(err)) showError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleDeleteRoom(roomId: string): Promise<void> {
    try {
      await api.deleteRoom(roomId);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) {
        const msg = err instanceof Error ? err.message : String(err);
        showError(msg);
        throw err;
      }
    }
    setStore((s) => {
      s.rooms = s.rooms.filter((r) => r.id !== roomId);
      delete s.roomDetails[roomId];
    });
    if (activeRoomId() === roomId) {
      closeActiveRoom();
    }
  }

  async function handlePromoteSessionToRoom(sessionId: string): Promise<void> {
    try {
      const room = await api.promoteSessionToRoom(sessionId, {
        additional_bot_ids: [],
      });
      setStore((s) => {
        s.sessions = s.sessions.filter((x) => x.id !== sessionId);
        const idx = s.rooms.findIndex((r) => r.id === room.id);
        if (idx >= 0) s.rooms[idx] = room;
        else s.rooms.unshift(room);
      });
      setActiveSessionId(null);
      openRoom(room.id, "sessions");
      void refreshActiveRoomDetail(room.id);
      void refreshBots();
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  }

  async function refreshAll() {
    try {
      const [status, sessions, rooms, bots, approvals, terminals, prs, tickets, routines, repoView] =
        await Promise.all([
          api.status(),
          api.listSessions(),
          api.listRooms().catch(() => [] as RoomSummary[]),
          api.listBots().catch(() => [] as BotProfile[]),
          api.listApprovals(),
          api.listTerminals(),
          api.listPrs(),
          api.listTickets(),
          api.listRoutines(),
          api.listRepos(),
        ]);
      setAuthRequired(false);
      setDaemonStatus(status);
      const bySession: Record<string, PendingApproval[]> = {};
      for (const a of approvals) {
        (bySession[a.session_id] ??= []).push(a);
      }
      setStore((s) => {
        s.sessions = sessions;
        s.rooms = rooms;
        s.bots = bots;
        s.approvals = bySession;
        s.terminals = terminals;
        s.prs = prs;
        s.tickets = tickets;
        s.routines = routines;
        s.repoView = repoView;
      });
      const curSid = activeSessionId();
      if (curSid) {
        void refreshActiveSessionDetail(curSid);
      }
      const curRid = activeRoomId();
      if (curRid) {
        void refreshActiveRoomDetail(curRid);
      }
    } catch (err) {
      if (isUnauthorizedError(err)) {
        setAuthRequired(true);
        return;
      }
      showError(err instanceof Error ? err.message : String(err));
    }
  }

  function handleNavigateFromNotification(payload: { url?: string; session_id?: string | null }) {
    if (payload.session_id) {
      setFullscreenTerminal(null);
      openSession(payload.session_id, "sessions");
      void refreshActiveSessionDetail(payload.session_id);
      return;
    }
    const url = (payload.url ?? "").toLowerCase();
    if (url.includes("approvals")) {
      setActiveSessionId(null);
      setActiveTab("approvals");
    } else if (url.includes("settings")) {
      setActiveSessionId(null);
      setActiveTab("more");
      navigateMoreSection("settings");
    } else if (url.includes("prs")) {
      setActiveSessionId(null);
      setActiveTab("prs");
    }
  }

  function applyDaemonEvent(ev: DaemonEvent) {
    switch (ev.type) {
      case "session_updated":
        setStore((s) => {
          const idx = s.sessions.findIndex((x) => x.id === ev.session.id);
          if (idx >= 0) s.sessions[idx] = ev.session;
          else s.sessions.push(ev.session);
        });
        break;
      case "session_removed":
        setStore((s) => {
          s.sessions = s.sessions.filter((x) => x.id !== ev.session_id);
          delete s.timelines[ev.session_id];
          delete s.loadedSessions[ev.session_id];
          delete s.approvals[ev.session_id];
          delete s.queues[ev.session_id];
        });
        if (activeSessionId() === ev.session_id) {
          setActiveSessionLoading(false);
          setActiveSessionLoadError(null);
          setActiveSessionId(null);
        }
        break;
      case "timeline_item": {
        const incoming = ev.item;
        setStore((s) => {
          const list = (s.timelines[ev.session_id] ??= []);
          if (incoming.type === "tool_call") {
            const idx = list.findIndex(
              (x) => x.type === "tool_call" && x.tool_call_id === incoming.tool_call_id,
            );
            if (idx >= 0) {
              list[idx] = incoming;
              return;
            }
          }
          list.push(incoming);
        });
        break;
      }
      case "message_delta":
        setStore((s) => {
          const list = (s.timelines[ev.session_id] ??= []);
          const existing = list.find(
            (x) =>
              (ev.kind === "agent_message" &&
                x.type === "agent_message" &&
                x.id === ev.message_id) ||
              (ev.kind === "agent_thought" &&
                x.type === "agent_thought" &&
                x.id === ev.message_id),
          );
          if (
            existing &&
            (existing.type === "agent_message" || existing.type === "agent_thought")
          ) {
            existing.text += ev.delta;
          } else {
            list.push({
              type: ev.kind,
              id: ev.message_id,
              text: ev.delta,
              ts_ms: ev.ts_ms,
            });
          }
        });
        break;
      case "approval_requested":
        setStore((s) => {
          const list = (s.approvals[ev.approval.session_id] ??= []);
          if (!list.some((a) => a.request_id === ev.approval.request_id)) {
            list.push(ev.approval);
          }
        });
        break;
      case "approval_resolved":
        setStore((s) => {
          const list = s.approvals[ev.session_id];
          if (list) {
            s.approvals[ev.session_id] = list.filter((a) => a.request_id !== ev.request_id);
          }
          const tl = s.timelines[ev.session_id];
          if (tl) {
            for (const item of tl) {
              if (item.type === "permission_request" && item.request_id === ev.request_id) {
                item.resolved_option_id = ev.option_id;
                item.cancelled = ev.option_id === null;
              }
            }
          }
        });
        break;
      case "queue_updated":
        setStore((s) => {
          s.queues[ev.session_id] = ev.queue;
        });
        break;
      case "terminal_updated":
        setStore((s) => {
          const idx = s.terminals.findIndex((t) => t.id === ev.terminal.id);
          if (idx >= 0) s.terminals[idx] = ev.terminal;
          else s.terminals.push(ev.terminal);
        });
        break;
      case "terminal_removed":
        setStore((s) => {
          s.terminals = s.terminals.filter((t) => t.id !== ev.terminal_id);
        });
        break;
      case "prs_changed":
        void refreshPrs();
        void refreshStatus();
        break;
      case "tickets_changed":
        void refreshTickets();
        void refreshStatus();
        break;
      case "routines_changed":
        void refreshRoutines();
        void refreshStatus();
        break;
      case "bots_changed":
        void refreshBots();
        break;
      case "room_updated":
        setStore((s) => {
          const idx = s.rooms.findIndex((r) => r.id === ev.room.id);
          if (idx >= 0) s.rooms[idx] = ev.room;
          else s.rooms.unshift(ev.room);
          if (s.roomDetails[ev.room.id]) {
            s.roomDetails[ev.room.id]!.room = ev.room;
          }
        });
        if (!ev.room.active_handle) {
          setRoomStreams((prev) => ({ ...prev, [ev.room.id]: null }));
        }
        break;
      case "room_removed":
        setStore((s) => {
          s.rooms = s.rooms.filter((r) => r.id !== ev.room_id);
          delete s.roomDetails[ev.room_id];
        });
        setRoomStreams((prev) => ({ ...prev, [ev.room_id]: null }));
        if (activeRoomId() === ev.room_id) {
          setActiveRoomId(null);
        }
        break;
      case "room_message_added":
        setStore((s) => {
          const detail = s.roomDetails[ev.room_id];
          if (detail && !detail.messages.some((m) => m.id === ev.message.id)) {
            detail.messages.push(ev.message);
          }
        });
        if (ev.message.sender_kind === "bot") {
          setRoomStreams((prev) => ({ ...prev, [ev.room_id]: null }));
        }
        break;
      case "room_bot_stream":
        setRoomStreams((prev) => {
          const cur = prev[ev.room_id];
          const sameTurn = cur && cur.handle === ev.handle && cur.sessionId === ev.session_id;
          const next: LiveRoomBotStream = sameTurn
            ? {
                ...cur,
                messageId: ev.message_id,
                text:
                  ev.kind === "agent_message"
                    ? cur.messageId === ev.message_id || !cur.text
                      ? cur.text + ev.delta
                      : `${cur.text}\n\n${ev.delta}`
                    : cur.text,
                thought: ev.kind === "agent_thought" ? cur.thought + ev.delta : cur.thought,
                tsMs: ev.ts_ms,
              }
            : {
                handle: ev.handle,
                sessionId: ev.session_id,
                messageId: ev.message_id,
                text: ev.kind === "agent_message" ? ev.delta : "",
                thought: ev.kind === "agent_thought" ? ev.delta : "",
                latestToolTitle: null,
                tsMs: ev.ts_ms,
              };
          return { ...prev, [ev.room_id]: next };
        });
        break;
      case "room_bot_tool_call":
        if (ev.item.type === "tool_call") {
          const toolTitle = ev.item.title || ev.item.kind || "Running tool";
          setRoomStreams((prev) => {
            const cur = prev[ev.room_id];
            const next: LiveRoomBotStream =
              cur && cur.handle === ev.handle
                ? { ...cur, latestToolTitle: toolTitle }
                : {
                    handle: ev.handle,
                    sessionId: ev.session_id,
                    messageId: "",
                    text: "",
                    thought: "",
                    latestToolTitle: toolTitle,
                    tsMs: ev.item.ts_ms,
                  };
            return { ...prev, [ev.room_id]: next };
          });
        } else if (ev.item.type === "permission_request") {
          if (activeRoomId() === ev.room_id) {
            void refreshActiveRoomDetail(ev.room_id);
          }
        }
        break;
      case "room_handoff_paused":
        setStore((s) => {
          const r = s.rooms.find((x) => x.id === ev.room_id);
          if (r) r.handoff_paused = ev.pause;
          if (s.roomDetails[ev.room_id]) {
            s.roomDetails[ev.room_id]!.room.handoff_paused = ev.pause;
          }
        });
        break;
      default:
        break;
    }
  }

  // Load session detail whenever activeSessionId changes
  createEffect(
    () => activeSessionId(),
    (sid) => {
      setActiveSessionLoadError(null);
      setActiveSessionSegment("chat");
      if (!sid) {
        setActiveSessionLoading(false);
        return;
      }
      void refreshActiveSessionDetail(sid);
    },
  );

  // Load room detail whenever activeRoomId changes
  createEffect(
    () => activeRoomId(),
    (rid) => {
      setActiveRoomSegment("chat");
      if (!rid) return;
      void refreshActiveRoomDetail(rid);
    },
  );

  // Connect daemon WebSocket reactively on host or token/reconnect change
  createEffect(
    () => ({ host: activeHostId(), epoch: connectionEpoch() }),
    () => {
      let closed = false;
      let ws: WebSocket | null = null;
      let retryTimer: number | null = null;

      setWsConnected(false);

      const connect = () => {
        if (closed) return;
        if (retryTimer !== null) {
          window.clearTimeout(retryTimer);
          retryTimer = null;
        }
        const socket = new WebSocket(wsUrl("ws"));
        ws = socket;
        socket.onopen = () => {
          if (closed) return;
          setWsConnected(true);
          void refreshAll();
        };
        socket.onmessage = (ev) => {
          if (closed || typeof ev.data !== "string") return;
          try {
            const event = JSON.parse(ev.data) as DaemonEvent;
            applyDaemonEvent(event);
          } catch {
            // Ignore malformed messages
          }
        };
        socket.onclose = () => {
          if (closed) return;
          setWsConnected(false);
          if (!authRequired()) {
            retryTimer = window.setTimeout(connect, 1800);
          }
        };
      };

      forceReconnectWs = () => {
        if (closed) return;
        if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
          connect();
        }
      };

      void refreshAll();
      connect();

      return () => {
        closed = true;
        forceReconnectWs = null;
        if (retryTimer !== null) window.clearTimeout(retryTimer);
        if (ws) {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onclose = null;
          ws.onerror = null;
          ws.close();
        }
      };
    },
  );

  // Lifecycle listeners: visualViewport keyboard height, foreground resume, SW messages
  onSettled(() => {
    setOnUnauthorized(() => setAuthRequired(true));
    void registerServiceWorker();
    void refreshRemotes();

    // Handle initial hash route if opened from a push notification
    if (window.location.hash) {
      handleNavigateFromNotification({ url: window.location.hash });
    }

    const isEditableElement = (el: Element | null): boolean => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable;
    };

    let rafId: number | null = null;
    let rafUntil = 0;
    let maxViewportHeight = Math.max(
      window.innerHeight,
      window.visualViewport ? Math.round(window.visualViewport.height) : 0,
    );
    let lastViewportWidth = window.visualViewport
      ? Math.round(window.visualViewport.width)
      : window.innerWidth;
    let attemptedScrollReset = false;

    const stopViewportLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const updateViewportMetrics = () => {
      const vv = window.visualViewport;
      if (vv && Math.abs(vv.scale - 1) > 0.01) return;

      const rootEl = document.documentElement;
      const curWidth = vv ? Math.round(vv.width) : window.innerWidth;
      const layoutHeight = window.innerHeight;
      const height = vv ? Math.round(vv.height) : layoutHeight;

      if (Math.abs(curWidth - lastViewportWidth) > 20) {
        lastViewportWidth = curWidth;
        maxViewportHeight = Math.max(layoutHeight, height);
      } else if (layoutHeight > maxViewportHeight) {
        maxViewportHeight = layoutHeight;
      } else if (height > maxViewportHeight) {
        maxViewportHeight = height;
      }

      // If running inside an iOS standalone WebClip whose viewport sits behind the
      // status bar (safe-area-inset-top > 0), add subtle top clearance so headers
      // stay below iOS 26+'s status-bar blur scrim.
      const sat = parseFloat(window.getComputedStyle(rootEl).getPropertyValue("--sat")) || 0;
      if (isIosDevice() && isStandalonePwa() && sat > 0) {
        rootEl.dataset.iosTranslucentStatus = "true";
      } else {
        delete rootEl.dataset.iosTranslucentStatus;
      }

      const fullHeight = Math.max(layoutHeight, maxViewportHeight);
      const heightDiff = Math.max(layoutHeight - height, fullHeight - height);
      const keyboardOpen = heightDiff > 100;

      rootEl.style.setProperty("--app-height", `${height}px`);
      if (keyboardOpen) {
        rootEl.dataset.keyboardOpen = "true";
      } else {
        delete rootEl.dataset.keyboardOpen;
      }

      // On iOS Safari / standalone PWA, focusing a bottom textarea triggers WebKit's
      // automatic scroll-into-view based on the pre-keyboard position, shifting the
      // root viewport upward while #root simultaneously shrinks to visualViewport.height.
      // First clear any document scroll and attempt a single scrollTo(0, 0) with #root
      // at top: 0 (so the focused input is already inside [0, height]). If WebKit still
      // holds visualViewport.offsetTop > 0 on the next frame, pin #root to offsetTop so
      // the composer never floats at the top above an empty gap.
      const hasDocScroll =
        window.scrollY !== 0 ||
        window.scrollX !== 0 ||
        rootEl.scrollTop !== 0 ||
        document.body.scrollTop !== 0;

      if (hasDocScroll) {
        rootEl.scrollTop = 0;
        document.body.scrollTop = 0;
        window.scrollTo(0, 0);
      }

      const offsetTop = vv ? Math.max(0, Math.round(vv.offsetTop)) : 0;
      if (offsetTop === 0) {
        attemptedScrollReset = false;
        rootEl.style.setProperty("--app-offset-top", "0px");
        rootEl.style.setProperty("--app-offset-bottom", `${Math.max(0, fullHeight - height)}px`);
        return;
      }

      if (!attemptedScrollReset) {
        attemptedScrollReset = true;
        rootEl.style.setProperty("--app-offset-top", "0px");
        rootEl.style.setProperty("--app-offset-bottom", `${Math.max(0, fullHeight - height)}px`);
        window.scrollTo(0, 0);
        const settledOffset = vv ? Math.max(0, Math.round(vv.offsetTop)) : 0;
        if (settledOffset === 0) {
          attemptedScrollReset = false;
        }
        return;
      }

      const offsetBottom = Math.max(0, fullHeight - (height + offsetTop));
      rootEl.style.setProperty("--app-offset-top", `${offsetTop}px`);
      rootEl.style.setProperty("--app-offset-bottom", `${offsetBottom}px`);
    };

    const startViewportLoop = (durationMs = 750) => {
      rafUntil = Math.max(rafUntil, performance.now() + durationMs);
      if (rafId !== null) return;
      const tick = () => {
        rafId = null;
        updateViewportMetrics();
        if (performance.now() < rafUntil) {
          rafId = window.requestAnimationFrame(tick);
        }
      };
      rafId = window.requestAnimationFrame(tick);
    };

    updateViewportMetrics();
    startViewportLoop(300);

    const handleViewportResize = () => {
      attemptedScrollReset = false;
      updateViewportMetrics();
      startViewportLoop(750);
    };

    const handleViewportScroll = () => {
      updateViewportMetrics();
      startViewportLoop(250);
    };

    const handleFocusIn = (ev: FocusEvent) => {
      if (!isEditableElement(ev.target instanceof Element ? ev.target : null)) return;
      attemptedScrollReset = false;
      updateViewportMetrics();
      startViewportLoop(800);
    };

    const handleFocusOut = () => {
      attemptedScrollReset = false;
      updateViewportMetrics();
      startViewportLoop(750);
    };

    const vv = window.visualViewport;
    vv?.addEventListener("resize", handleViewportResize);
    vv?.addEventListener("scroll", handleViewportScroll);
    window.addEventListener("resize", handleViewportResize);
    window.addEventListener("scroll", handleViewportScroll, { passive: true });
    window.addEventListener("orientationchange", handleViewportResize);
    document.addEventListener("focusin", handleFocusIn);
    document.addEventListener("focusout", handleFocusOut);

    const handleResume = () => {
      if (document.visibilityState === "hidden") return;
      forceReconnectWs?.();
      if (!authRequired()) {
        void refreshAll();
        const sid = activeSessionId();
        if (sid) void refreshActiveSessionDetail(sid);
      }
    };

    document.addEventListener("visibilitychange", handleResume);
    window.addEventListener("focus", handleResume);
    window.addEventListener("online", handleResume);

    const handleSwMessage = (ev: MessageEvent) => {
      const data = ev.data as { type?: string; url?: string; session_id?: string | null } | null;
      if (data && data.type === "sentinel:navigate") {
        handleNavigateFromNotification({ url: data.url, session_id: data.session_id });
      }
    };
    navigator.serviceWorker?.addEventListener("message", handleSwMessage);

    const handlePopState = () => {
      if (ignoreNextPopstate) {
        ignoreNextPopstate = false;
        return;
      }
      if (fullscreenTerminal()) {
        setFullscreenTerminal(null);
        return;
      }
      if (activeSessionId()) {
        setActiveSessionId(null);
        return;
      }
      if (activeRoomId()) {
        setActiveRoomId(null);
        return;
      }
      if (activeTab() === "more" && moreSection() !== "menu") {
        setMoreSection("menu");
        return;
      }
      if (activeTab() === "prs" && selectedPrId()) {
        setSelectedPrId(null);
        return;
      }
    };
    window.addEventListener("popstate", handlePopState);

    return () => {
      setOnUnauthorized(null);
      stopViewportLoop();
      vv?.removeEventListener("resize", handleViewportResize);
      vv?.removeEventListener("scroll", handleViewportScroll);
      window.removeEventListener("resize", handleViewportResize);
      window.removeEventListener("scroll", handleViewportScroll);
      window.removeEventListener("orientationchange", handleViewportResize);
      document.removeEventListener("focusin", handleFocusIn);
      document.removeEventListener("focusout", handleFocusOut);
      document.removeEventListener("visibilitychange", handleResume);
      window.removeEventListener("focus", handleResume);
      window.removeEventListener("online", handleResume);
      navigator.serviceWorker?.removeEventListener("message", handleSwMessage);
      window.removeEventListener("popstate", handlePopState);
      if (errorTimer !== null) window.clearTimeout(errorTimer);
    };
  });

  function handleSelectHost(host: ActiveHostTarget) {
    setActiveHost(host);
    setWsConnected(false);
    setDaemonStatus(null);
    setActiveSessionId(null);
    setActiveRoomId(null);
    setSelectedPrId(null);
    setFullscreenTerminal(null);
    setStore((s) => {
      s.sessions = [];
      s.terminals = [];
      s.timelines = {};
      s.loadedSessions = {};
      s.approvals = {};
      s.queues = {};
      s.prs = [];
      s.tickets = [];
      s.routines = [];
      s.repoView = null;
    });
    setActiveHostName(host.name);
    setActiveHostId(host.id);
  }

  async function handleAuthSubmit(e: Event) {
    e.preventDefault();
    const tok = authTokenDraft().trim();
    if (!tok) return;
    setAuthSubmitting(true);
    try {
      setLocalToken(tok);
      await api.status();
      setAuthRequired(false);
      setAuthTokenDraft("");
      setConnectionEpoch((n) => n + 1);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setAuthSubmitting(false);
    }
  }

  function openNewSession(cwd?: string, runtime?: RuntimeKind) {
    setNewSessionCwd(cwd);
    setNewSessionRuntime(runtime);
    setNewSessionOpen(true);
  }

  const navItems: Array<{
    id: MobileTab;
    label: string;
    icon: string;
    badge?: () => number;
  }> = [
    { id: "sessions", label: "Sessions", icon: "◈" },
    {
      id: "approvals",
      label: "Approvals",
      icon: "✓",
      badge: () => totalPendingApprovals(),
    },
    { id: "prs", label: "PRs", icon: "⎇" },
    { id: "more", label: "More", icon: "☰" },
  ];

  return (
    <div class="relative flex h-full w-full flex-col bg-background text-foreground overflow-hidden">
      {/* Error Toast */}
      <Show when={errorBanner()}>
        {(msg) => (
          <div class="safe-top absolute inset-x-3 top-2 z-50 mx-auto max-w-md">
            <div class="flex items-center justify-between gap-2 rounded-xl border border-red-500/40 bg-red-950/95 px-3.5 py-2.5 text-xs text-red-100 shadow-xl backdrop-blur-sm">
              <span class="break-words">{msg()}</span>
              <button
                type="button"
                onClick={() => setErrorBanner(null)}
                class="shrink-0 text-red-300 px-1"
              >
                ✕
              </button>
            </div>
          </div>
        )}
      </Show>

      {/* 401 Auth Required Screen */}
      <Show
        when={!authRequired()}
        fallback={
          <div class="safe-top safe-bottom flex flex-1 flex-col items-center justify-center p-5">
            <form
              onSubmit={handleAuthSubmit}
              class="w-full max-w-sm rounded-2xl border border-border bg-card p-5 shadow-xl space-y-4"
            >
              <div class="space-y-1">
                <div class="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-background text-lg text-emerald-400">
                  ◈
                </div>
                <h1 class="pt-1 text-lg font-bold text-foreground">Agent Sentinel</h1>
                <p class="text-xs text-muted-foreground">
                  This daemon requires a Bearer token. Enter your access token to connect.
                </p>
              </div>
              <input
                type="password"
                value={authTokenDraft()}
                onInput={(e) => setAuthTokenDraft(e.currentTarget.value)}
                placeholder="Enter bearer token"
                autocomplete="current-password"
                class={`${INPUT_CLS} font-mono`}
              />
              <UiButton
                type="submit"
                size="lg"
                class="w-full"
                disabled={authSubmitting() || authTokenDraft().trim().length === 0}
              >
                {authSubmitting() ? "Connecting…" : "Connect"}
              </UiButton>
            </form>
          </div>
        }
      >
        <div class="relative flex flex-1 min-h-0 flex-col overflow-hidden">
          {/* Base Layer: Top-Level 4-Tab Views (kept mounted so swipe-back reveals it seamlessly & keeps scroll state) */}
          <div
            ref={baseLayerEl}
            aria-hidden={hasFullscreenOverlay() ? "true" : undefined}
            class={[
              "flex flex-1 min-h-0 flex-col",
              hasFullscreenOverlay() ? "pointer-events-none select-none" : "",
            ].join(" ")}
          >
            <main class="flex-1 min-h-0 flex flex-col">
              <Switch>
                <Match when={activeTab() === "sessions"}>
                  <SessionsTab
                    sessions={store.sessions}
                    rooms={store.rooms}
                    botsCount={store.bots.length}
                    approvalsBySession={approvalsCountBySession()}
                    activeHostName={activeHostName()}
                    wsConnected={wsConnected()}
                    onSelectSession={(sid) => openSession(sid)}
                    onSelectRoom={(rid) => openRoom(rid)}
                    onDeleteSession={(sid, opts) => handleDeleteSession(sid, opts)}
                    onDeleteRoom={(rid) => handleDeleteRoom(rid)}
                    onNewSession={() => openNewSession()}
                    onOpenBots={() => setBotsManagerOpen(true)}
                    onRefresh={() => void refreshAll()}
                  />
                </Match>

                <Match when={activeTab() === "approvals"}>
                  <ApprovalsTab
                    approvals={allPendingApprovals()}
                    sessions={store.sessions}
                    onOpenChat={(sid) => openSession(sid, "sessions")}
                    onRefresh={() => void refreshAll()}
                    onError={showError}
                  />
                </Match>

                <Match when={activeTab() === "prs"}>
                  <PrsTab
                    prs={store.prs}
                    selectedPrId={selectedPrId()}
                    onSelectPr={navigatePrDetail}
                    onOpenSession={(sid) => openSession(sid, "sessions")}
                    onPrsUpdated={() => void refreshPrs()}
                    onError={showError}
                  />
                </Match>

                <Match when={activeTab() === "more"}>
                  <MoreTab
                    section={moreSection()}
                    onSectionChange={navigateMoreSection}
                    daemonStatus={daemonStatus()}
                    repoView={store.repoView}
                    tickets={store.tickets}
                    routines={store.routines}
                    remotes={remotes()}
                    activeHostId={activeHostId()}
                    activeHostName={activeHostName()}
                    onSelectHost={handleSelectHost}
                    onRemotesChanged={() => void refreshRemotes()}
                    onNewSessionForCwd={(cwd) => openNewSession(cwd, "acp")}
                    onOpenSession={(sid) => openSession(sid, "sessions")}
                    onRefreshRepos={() => void refreshRepos()}
                    onRefreshTickets={() => void refreshTickets()}
                    onRefreshRoutines={() => void refreshRoutines()}
                    onTokenSaved={() => setConnectionEpoch((n) => n + 1)}
                    onError={showError}
                  />
                </Match>
              </Switch>
            </main>

            {/* 4-Tab Bottom Navigation Bar */}
            <nav class="safe-bottom border-t border-border bg-card shrink-0">
              <div class="grid grid-cols-4">
                {navItems.map((item) => {
                  const isActive = () => activeTab() === item.id;
                  const count = () => item.badge?.() ?? 0;
                  return (
                    <button
                      type="button"
                      onClick={() => {
                        if (item.id === "more" && activeTab() === "more") {
                          navigateMoreSection("menu");
                        }
                        if (item.id === "prs" && activeTab() === "prs") {
                          navigatePrDetail(null);
                        }
                        setActiveTab(item.id);
                      }}
                      class={[
                        "relative flex flex-col items-center justify-center gap-0.5 py-2.5 text-[11px] font-medium transition-colors select-none touch-manipulation",
                        isActive() ? "text-foreground" : "text-muted-foreground",
                      ].join(" ")}
                    >
                      <span
                        class={[
                          "relative text-base leading-none",
                          isActive() ? "text-emerald-400" : "",
                        ].join(" ")}
                      >
                        {item.icon}
                        <Show when={count() > 0}>
                          <span class="absolute -right-3 -top-1.5 inline-flex min-w-4 h-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-bold text-zinc-950">
                            {count() > 99 ? "99+" : count()}
                          </span>
                        </Show>
                      </span>
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>
            </nav>
          </div>

          {/* Dimming Scrim between base layer and foreground view */}
          <Show when={hasFullscreenOverlay()}>
            <div
              ref={scrimEl}
              class="pointer-events-none absolute inset-0 z-20 bg-black/45"
            />
          </Show>

          {/* Overlay Layer: Full-screen Session Chat View (supports swipe-back from Chat tab!) */}
          <Show when={!fullscreenTerminal() && activeSession()}>
            {(sess) => (
              <div class="absolute inset-0 z-30 flex flex-col">
                <SwipeBackView
                  enabled={activeSessionSegment() === "chat"}
                  onBack={closeActiveSession}
                  onDragProgress={updateBackdropDrag}
                >
                  <SessionChatView
                    session={sess()}
                    timeline={activeTimeline()}
                    approvals={activeApprovals()}
                    queuedPrompts={activeQueue()}
                    linkedPrId={linkedPrForActiveSession()}
                    terminals={store.terminals}
                    loading={isActiveSessionLoading()}
                    loadError={activeSessionLoadError()}
                    onRetryLoad={() => void refreshActiveSessionDetail(sess().id)}
                    onBack={closeActiveSession}
                    onSegmentChange={setActiveSessionSegment}
                    onSessionUpdated={(updated) => {
                      setStore((s) => {
                        const idx = s.sessions.findIndex((x) => x.id === updated.id);
                        if (idx >= 0) s.sessions[idx] = updated;
                        else s.sessions.push(updated);
                      });
                    }}
                    onPromoteToRoom={() => handlePromoteSessionToRoom(sess().id)}
                    onDeleteSession={(opts) => handleDeleteSession(sess().id, opts)}
                    onTerminalCreated={(t) => {
                      setStore((s) => {
                        if (!s.terminals.some((x) => x.id === t.id)) s.terminals.push(t);
                      });
                    }}
                    onError={showError}
                  />
                </SwipeBackView>
              </div>
            )}
          </Show>

          {/* Overlay Layer: Full-screen Multi-Agent Room View (supports swipe-back from left edge!) */}
          <Show when={!fullscreenTerminal() && !activeSession() && activeRoom()}>
            {(rm) => (
              <div class="absolute inset-0 z-30 flex flex-col">
                <SwipeBackView
                  enabled={activeRoomSegment() === "chat"}
                  onBack={closeActiveRoom}
                  onDragProgress={updateBackdropDrag}
                >
                  <RoomChatView
                    room={rm()}
                    detail={activeRoomDetail()}
                    liveStream={activeRoomLiveStream()}
                    bots={store.bots}
                    terminals={store.terminals}
                    onBack={closeActiveRoom}
                    onSegmentChange={setActiveRoomSegment}
                    onRefreshRoom={() => refreshActiveRoomDetail(rm().id)}
                    onRoomUpdated={(updated) => {
                      setStore((s) => {
                        const idx = s.rooms.findIndex((x) => x.id === updated.id);
                        if (idx >= 0) s.rooms[idx] = updated;
                        else s.rooms.unshift(updated);
                        if (s.roomDetails[updated.id]) {
                          s.roomDetails[updated.id]!.room = updated;
                        }
                      });
                    }}
                    onDeleteRoom={() => handleDeleteRoom(rm().id)}
                    onOpenBotsManager={() => setBotsManagerOpen(true)}
                    onTerminalCreated={(t) => {
                      setStore((s) => {
                        if (!s.terminals.some((x) => x.id === t.id)) s.terminals.push(t);
                      });
                    }}
                    onError={showError}
                  />
                </SwipeBackView>
              </div>
            )}
          </Show>

          {/* Overlay Layer: Full-screen PTY Terminal View (edge swipe-back!) */}
          <Show when={fullscreenTerminal()}>
            {(term) => (
              <div class="absolute inset-0 z-30 flex flex-col">
                <SwipeBackView
                  edgeOnly
                  onBack={closeFullscreenTerminal}
                  onDragProgress={updateBackdropDrag}
                >
                  <div class="flex h-full min-h-0 flex-col bg-background">
                    <header class="safe-top-header flex items-center justify-between gap-2 border-b border-border bg-card px-2.5 pb-2 shrink-0">
                      <div class="flex items-center gap-2 min-w-0">
                        <button
                          type="button"
                          onClick={closeFullscreenTerminal}
                          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-secondary text-base text-foreground active:bg-accent"
                        >
                          ←
                        </button>
                        <div class="truncate text-sm font-semibold text-foreground">
                          {term().title || "PTY Terminal"}
                        </div>
                      </div>
                      <UiButton
                        variant="destructive"
                        size="sm"
                        onClick={async () => {
                          try {
                            await api.killTerminal(term().id);
                          } catch {
                            // Ignore if already exited
                          }
                          closeFullscreenTerminal();
                        }}
                      >
                        Kill
                      </UiButton>
                    </header>
                    <div class="flex-1 min-h-0">
                      <MobileTerminalPane terminalId={term().id} />
                    </div>
                  </div>
                </SwipeBackView>
              </div>
            )}
          </Show>
        </div>

        {/* New Session / Room Bottom Sheet */}
        <NewSessionSheet
          open={newSessionOpen()}
          onOpenChange={setNewSessionOpen}
          availableAgents={daemonStatus()?.available_agents ?? []}
          bots={store.bots}
          repoView={store.repoView}
          initialCwd={newSessionCwd()}
          initialRuntime={newSessionRuntime()}
          onCreatedSession={(sess) => {
            setStore((s) => {
              if (!s.sessions.some((x) => x.id === sess.id)) {
                s.sessions.unshift(sess);
              }
              s.timelines[sess.id] = [];
              s.loadedSessions[sess.id] = true;
            });
            openSession(sess.id, "sessions");
          }}
          onCreatedRoom={(rm) => {
            setStore((s) => {
              if (!s.rooms.some((x) => x.id === rm.id)) {
                s.rooms.unshift(rm);
              }
              s.roomDetails[rm.id] = { room: rm, messages: [], approvals: [] };
            });
            openRoom(rm.id, "sessions");
          }}
          onCreatedTerminal={(term) => {
            setStore((s) => {
              if (!s.terminals.some((x) => x.id === term.id)) {
                s.terminals.unshift(term);
              }
            });
            openFullscreenTerminal(term);
          }}
          onOpenBotsManager={() => setBotsManagerOpen(true)}
          onError={showError}
        />

        {/* Bots & Personas Manager Sheet */}
        <BotsManagerSheet
          open={botsManagerOpen()}
          onOpenChange={setBotsManagerOpen}
          bots={store.bots}
          cwdHint={activeRoom()?.cwd ?? activeSession()?.cwd}
          onBotsChanged={() => refreshBots()}
          onError={showError}
        />
      </Show>
    </div>
  );
}
