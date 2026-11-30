import { Show, createEffect, createMemo, createSignal, onCleanup, onSettled } from "solid-js";
import { SentinelShell, useNavigation, useToasts, type ShellView } from "@sentinel/ui-kit/app";
import { SwipeBackView } from "@sentinel/ui-kit/components";
import {
  DaemonError,
  removeRoom,
  removeSession,
  upsertRoom,
  upsertSession,
  upsertTerminal,
  useDaemon,
  useRoomDetail,
  useSessionDetail,
  type HostTarget,
  type RuntimeKind,
  type TerminalSummary,
} from "@sentinel/ui-kit/daemon";
import { BotsManagerSheet } from "./components/BotsManagerSheet";
import { MobileTerminalPane } from "./components/MobileTerminalPane";
import { NewSessionSheet } from "./components/NewSessionSheet";
import { RoomChatView } from "./components/RoomChatView";
import { SessionChatView, type ChatSegment } from "./components/SessionChatView";
import { UiButton } from "./components/ui/primitives";
import type { MobileTab, MoreSection } from "./ui-types";
import { ApprovalsTab } from "./views/ApprovalsTab";
import { MoreTab } from "./views/MoreTab";
import { PrsTab } from "./views/PrsTab";
import { SessionsTab } from "./views/SessionsTab";

type HistoryViewKind = "session" | "room" | "terminal" | "more_section" | "pr_detail";

export function App() {
  const daemon = useDaemon();
  const toasts = useToasts();
  const nav = useNavigation();
  const s = daemon.state;
  const api = daemon.api;

  const [moreSection, setMoreSection] = createSignal<MoreSection>("menu");
  const [selectedPrId, setSelectedPrId] = createSignal<string | null>(null);
  const [activeSessionId, setActiveSessionId] = createSignal<string | null>(null);
  const [activeRoomId, setActiveRoomId] = createSignal<string | null>(null);
  const [activeSessionSegment, setActiveSessionSegment] = createSignal<ChatSegment>("chat");
  const [activeRoomSegment, setActiveRoomSegment] = createSignal<ChatSegment>("chat");
  const [fullscreenTerminal, setFullscreenTerminal] = createSignal<TerminalSummary | null>(null);
  const [botsManagerOpen, setBotsManagerOpen] = createSignal(false);
  const [newSessionOpen, setNewSessionOpen] = createSignal(false);
  const [newSessionCwd, setNewSessionCwd] = createSignal<string | undefined>(undefined);
  const [newSessionRuntime, setNewSessionRuntime] = createSignal<RuntimeKind | undefined>(undefined);

  const session = useSessionDetail(activeSessionId);
  const room = useRoomDetail(activeRoomId);

  let ignoreNextPopstate = false;
  let baseLayerEl: HTMLDivElement | undefined;
  let scrimEl: HTMLDivElement | undefined;

  const currentTab = () => (nav.view() ?? "sessions") as MobileTab;
  const showError = toasts.error;

  // Pushed screens get a history entry so the system back gesture closes them.
  function pushHistoryView(kind: HistoryViewKind) {
    try {
      const current = window.history.state as { sentinelNav?: HistoryViewKind } | null;
      if (current?.sentinelNav === kind) return;
      window.history.pushState({ sentinelNav: kind }, "");
    } catch {
      // history can be unavailable in restricted contexts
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
      // history can be unavailable in restricted contexts
    }
  }

  function openSession(sid: string, targetTab?: MobileTab) {
    if (targetTab) nav.navigate(targetTab);
    setActiveRoomId(null);
    if (activeSessionId() !== sid) pushHistoryView("session");
    setActiveSessionId(sid);
  }

  function closeActiveSession() {
    setActiveSessionId(null);
    popHistoryIfMatches("session");
  }

  function openRoom(rid: string, targetTab?: MobileTab) {
    if (targetTab) nav.navigate(targetTab);
    setActiveSessionId(null);
    if (activeRoomId() !== rid) pushHistoryView("room");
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
    if (section !== "menu" && prev === "menu") pushHistoryView("more_section");
    else if (section === "menu" && prev !== "menu") popHistoryIfMatches("more_section");
    setMoreSection(section);
  }

  function navigatePrDetail(prId: string | null) {
    const prev = selectedPrId();
    if (prId && !prev) pushHistoryView("pr_detail");
    else if (!prId && prev) popHistoryIfMatches("pr_detail");
    setSelectedPrId(prId);
  }

  // Parallax of the shell under a pushed screen while it is swiped away.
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
    baseLayerEl.style.transition = isSnapping ? "transform 200ms cubic-bezier(0.22, 1, 0.36, 1)" : "none";
    baseLayerEl.style.transform = `translate3d(${parallaxX}%, 0, 0)`;
    scrimEl.style.transition = isSnapping ? "opacity 200ms cubic-bezier(0.22, 1, 0.36, 1)" : "none";
    scrimEl.style.opacity = String(1 - clamped);
  }

  const activeSession = () => (fullscreenTerminal() ? null : session.session());
  const activeRoom = () => (fullscreenTerminal() || session.session() ? null : room.room());
  const hasFullscreenOverlay = createMemo(() => Boolean(fullscreenTerminal() || session.session() || room.room()));

  const linkedPrForActiveSession = createMemo(() => {
    const sid = activeSessionId();
    return sid ? (s.prs.find((p) => p.session_id === sid)?.id ?? null) : null;
  });

  const approvalsCountBySession = createMemo(() => {
    const map: Record<string, number> = {};
    for (const [sid, arr] of Object.entries(s.approvals)) map[sid] = arr?.length ?? 0;
    return map;
  });

  async function handleDeleteSession(sessionId: string, opts?: { cleanupWorktree?: boolean }): Promise<void> {
    if (opts?.cleanupWorktree) {
      try {
        await api.cleanupWorktree(sessionId);
      } catch {
        // Best effort: never block deleting a broken session on worktree cleanup.
      }
    }
    try {
      await api.stopSession(sessionId);
    } catch (err) {
      // Already gone on the daemon (404): still drop it here.
      if (!(err instanceof DaemonError && err.status === 404)) {
        showError(err instanceof Error ? err.message : String(err));
        throw err;
      }
    }
    daemon.update((d) => removeSession(d, sessionId));
    if (activeSessionId() === sessionId) closeActiveSession();
  }

  async function handleDeleteRoom(roomId: string): Promise<void> {
    try {
      await api.deleteRoom(roomId);
    } catch (err) {
      if (!(err instanceof DaemonError && err.status === 404)) {
        showError(err instanceof Error ? err.message : String(err));
        throw err;
      }
    }
    daemon.update((d) => removeRoom(d, roomId));
    if (activeRoomId() === roomId) closeActiveRoom();
  }

  async function handlePromoteSessionToRoom(sessionId: string): Promise<void> {
    try {
      const promoted = await api.promoteSessionToRoom(sessionId, { additional_bot_ids: [] });
      daemon.update((d) => {
        d.sessions = d.sessions.filter((x) => x.id !== sessionId);
        upsertRoom(d, promoted);
      });
      setActiveSessionId(null);
      openRoom(promoted.id, "sessions");
      void daemon.refreshBots();
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  }

  function handleSelectHost(host: HostTarget) {
    daemon.setActiveHost(host);
    setActiveSessionId(null);
    setActiveRoomId(null);
    setSelectedPrId(null);
    setFullscreenTerminal(null);
  }

  function openNewSession(cwd?: string, runtime?: RuntimeKind) {
    setNewSessionCwd(cwd);
    setNewSessionRuntime(runtime);
    setNewSessionOpen(true);
  }

  createEffect(activeSessionId, () => void setActiveSessionSegment("chat"));
  createEffect(activeRoomId, () => void setActiveRoomSegment("chat"));

  onCleanup(
    daemon.onEvent((ev) => {
      if (ev.type === "session_removed" && activeSessionId() === ev.session_id) setActiveSessionId(null);
      if (ev.type === "room_removed" && activeRoomId() === ev.room_id) setActiveRoomId(null);
    }),
  );

  onCleanup(
    nav.onDeepLink((link) => {
      switch (link.kind) {
        case "session":
          setFullscreenTerminal(null);
          openSession(link.sessionId, "sessions");
          return true;
        case "room":
          setFullscreenTerminal(null);
          openRoom(link.roomId, "sessions");
          return true;
        case "view":
          setActiveSessionId(null);
          setActiveRoomId(null);
          if (link.view === "settings") {
            nav.navigate("more");
            navigateMoreSection("settings");
            return true;
          }
          return false;
        case "external":
          return false;
      }
    }),
  );

  onSettled(() => {
    const handlePopState = () => {
      if (ignoreNextPopstate) {
        ignoreNextPopstate = false;
        return;
      }
      if (fullscreenTerminal()) setFullscreenTerminal(null);
      else if (activeSessionId()) setActiveSessionId(null);
      else if (activeRoomId()) setActiveRoomId(null);
      else if (currentTab() === "more" && moreSection() !== "menu") setMoreSection("menu");
      else if (currentTab() === "prs" && selectedPrId()) setSelectedPrId(null);
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  });

  const views: ShellView[] = [
    {
      id: "sessions",
      label: "Sessions",
      icon: "◈",
      render: () => (
        <SessionsTab
          sessions={s.sessions}
          rooms={s.rooms}
          botsCount={s.bots.length}
          approvalsBySession={approvalsCountBySession()}
          activeHostName={daemon.activeHost().name}
          wsConnected={daemon.eventStream() === "open"}
          onSelectSession={(sid) => openSession(sid)}
          onSelectRoom={(rid) => openRoom(rid)}
          onDeleteSession={(sid, opts) => handleDeleteSession(sid, opts)}
          onDeleteRoom={(rid) => handleDeleteRoom(rid)}
          onNewSession={() => openNewSession()}
          onOpenBots={() => setBotsManagerOpen(true)}
          onRefresh={() => void daemon.refreshAll()}
        />
      ),
    },
    {
      id: "approvals",
      label: "Approvals",
      icon: "✓",
      badge: daemon.approvalCount,
      render: () => (
        <ApprovalsTab
          approvals={daemon.approvals()}
          sessions={s.sessions}
          onOpenChat={(sid) => openSession(sid, "sessions")}
          onRefresh={() => void daemon.refreshAll()}
          onError={showError}
        />
      ),
    },
    {
      id: "prs",
      label: "PRs",
      icon: "⎇",
      onReselect: () => navigatePrDetail(null),
      render: () => (
        <PrsTab
          prs={s.prs}
          selectedPrId={selectedPrId()}
          onSelectPr={navigatePrDetail}
          onOpenSession={(sid) => openSession(sid, "sessions")}
          onPrsUpdated={() => void daemon.refreshPrs()}
          onError={showError}
        />
      ),
    },
    {
      id: "more",
      label: "More",
      icon: "☰",
      onReselect: () => navigateMoreSection("menu"),
      render: () => (
        <MoreTab
          section={moreSection()}
          onSectionChange={navigateMoreSection}
          daemonStatus={s.status}
          repoView={s.repoView}
          tickets={s.tickets}
          routines={s.routines}
          remotes={daemon.remotes()}
          activeHostId={daemon.activeHost().id}
          activeHostName={daemon.activeHost().name}
          onSelectHost={handleSelectHost}
          onRemotesChanged={() => void daemon.refreshRemotes()}
          onNewSessionForCwd={(cwd) => openNewSession(cwd, "acp")}
          onOpenSession={(sid) => openSession(sid, "sessions")}
          onRefreshRepos={() => void daemon.refreshRepos()}
          onRefreshTickets={() => void daemon.refreshTickets()}
          onRefreshRoutines={() => void daemon.refreshRoutines()}
          // MoreTab writes the token itself; re-read it and reconnect.
          onTokenSaved={() => void daemon.connection.resolveLocal().then(daemon.reconnect)}
          onError={showError}
        />
      ),
    },
  ];

  return (
    <SentinelShell views={views} obscured={hasFullscreenOverlay()} baseRef={(el) => (baseLayerEl = el)}>
      <Show when={hasFullscreenOverlay()}>
        <div ref={scrimEl} class="pointer-events-none absolute inset-0 z-20 bg-black/45" />
      </Show>

      <Show when={activeSession()}>
        {(sess) => (
          <div class="absolute inset-0 z-30 flex flex-col">
            <SwipeBackView
              enabled={activeSessionSegment() === "chat"}
              onBack={closeActiveSession}
              onDragProgress={updateBackdropDrag}
            >
              <SessionChatView
                session={sess()}
                timeline={session.timeline()}
                approvals={session.approvals()}
                queuedPrompts={session.queue()}
                linkedPrId={linkedPrForActiveSession()}
                terminals={s.terminals}
                loading={session.loading()}
                loadError={session.error()}
                onRetryLoad={session.reload}
                onBack={closeActiveSession}
                onSegmentChange={setActiveSessionSegment}
                onSessionUpdated={(updated) => daemon.update((d) => upsertSession(d, updated))}
                onPromoteToRoom={() => handlePromoteSessionToRoom(sess().id)}
                onDeleteSession={(opts) => handleDeleteSession(sess().id, opts)}
                onTerminalCreated={(t) => daemon.update((d) => upsertTerminal(d, t))}
                onError={showError}
              />
            </SwipeBackView>
          </div>
        )}
      </Show>

      <Show when={activeRoom()}>
        {(rm) => (
          <div class="absolute inset-0 z-30 flex flex-col">
            <SwipeBackView
              enabled={activeRoomSegment() === "chat"}
              onBack={closeActiveRoom}
              onDragProgress={updateBackdropDrag}
            >
              <RoomChatView
                room={rm()}
                detail={room.detail()}
                liveStream={room.liveStream()}
                bots={s.bots}
                terminals={s.terminals}
                onBack={closeActiveRoom}
                onSegmentChange={setActiveRoomSegment}
                onRefreshRoom={room.reload}
                onRoomUpdated={(updated) => daemon.update((d) => upsertRoom(d, updated))}
                onDeleteRoom={() => handleDeleteRoom(rm().id)}
                onOpenBotsManager={() => setBotsManagerOpen(true)}
                onTerminalCreated={(t) => daemon.update((d) => upsertTerminal(d, t))}
                onError={showError}
              />
            </SwipeBackView>
          </div>
        )}
      </Show>

      <Show when={fullscreenTerminal()}>
        {(term) => (
          <div class="absolute inset-0 z-30 flex flex-col">
            <SwipeBackView edgeOnly onBack={closeFullscreenTerminal} onDragProgress={updateBackdropDrag}>
              <div class="flex h-full min-h-0 flex-col bg-background">
                <header class="safe-top-header flex shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-2.5 pb-2">
                  <div class="flex min-w-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={closeFullscreenTerminal}
                      class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-secondary text-base text-foreground active:bg-accent"
                    >
                      ←
                    </button>
                    <div class="truncate text-sm font-semibold text-foreground">{term().title || "PTY Terminal"}</div>
                  </div>
                  <UiButton
                    variant="destructive"
                    size="sm"
                    onClick={async () => {
                      try {
                        await api.killTerminal(term().id);
                      } catch {
                        // already exited
                      }
                      closeFullscreenTerminal();
                    }}
                  >
                    Kill
                  </UiButton>
                </header>
                <div class="min-h-0 flex-1">
                  <MobileTerminalPane terminalId={term().id} />
                </div>
              </div>
            </SwipeBackView>
          </div>
        )}
      </Show>

      <NewSessionSheet
        open={newSessionOpen()}
        onOpenChange={setNewSessionOpen}
        availableAgents={s.status?.available_agents ?? []}
        bots={s.bots}
        repoView={s.repoView}
        initialCwd={newSessionCwd()}
        initialRuntime={newSessionRuntime()}
        onCreatedSession={(sess) => {
          daemon.update((d) => {
            upsertSession(d, sess, "start");
            d.timelines[sess.id] = [];
            d.loadedSessions[sess.id] = true;
          });
          openSession(sess.id, "sessions");
        }}
        onCreatedRoom={(rm) => {
          daemon.update((d) => {
            upsertRoom(d, rm);
            d.roomDetails[rm.id] = { room: rm, messages: [], approvals: [] };
          });
          openRoom(rm.id, "sessions");
        }}
        onCreatedTerminal={(term) => {
          daemon.update((d) => upsertTerminal(d, term, "start"));
          openFullscreenTerminal(term);
        }}
        onOpenBotsManager={() => setBotsManagerOpen(true)}
        onError={showError}
      />

      <BotsManagerSheet
        open={botsManagerOpen()}
        onOpenChange={setBotsManagerOpen}
        bots={s.bots}
        cwdHint={room.room()?.cwd ?? session.session()?.cwd}
        onBotsChanged={() => daemon.refreshBots()}
        onError={showError}
      />
    </SentinelShell>
  );
}
