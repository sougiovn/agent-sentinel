import { Show, createSignal, onCleanup, onSettled } from "solid-js";
import { SentinelShell, useNavigation, useToasts, type ShellView } from "@sentinel/ui-kit/app";
import { SwipeBackView } from "@sentinel/ui-kit/components";
import {
  upsertRoom,
  upsertTerminal,
  useDaemon,
  useRoomDetail,
  type HostTarget,
  type TerminalSummary,
} from "@sentinel/ui-kit/daemon";
import {
  SentinelFeatures,
  approvalsShellView,
  sessionsShellView,
  useDeleteRoom,
  useNewSession,
  type FeatureSlots,
} from "@sentinel/ui-kit/features";
import { BotsManagerSheet } from "./components/BotsManagerSheet";
import { MobileDiffViewer } from "./components/MobileDiffViewer";
import { MobileTerminalPane } from "./components/MobileTerminalPane";
import { RoomChatView } from "./components/RoomChatView";
import { UiButton } from "./components/ui/primitives";
import type { MobileTab, MoreSection } from "./ui-types";
import { MoreTab } from "./views/MoreTab";
import { PrsTab } from "./views/PrsTab";

type HistoryViewKind = "terminal" | "more_section" | "pr_detail";

const MORE_SECTIONS: MoreSection[] = ["repos", "tickets", "routines", "agents", "remotes", "settings"];

function RoomDetailPane(props: {
  roomId: string;
  onBack: () => void;
  setSwipeBack: (enabled: boolean) => void;
  onOpenBotsManager: () => void;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const deleteRoom = useDeleteRoom();
  const room = useRoomDetail(() => props.roomId);
  return (
    <Show when={room.room()}>
      {(rm) => (
        <RoomChatView
          room={rm()}
          detail={room.detail()}
          liveStream={room.liveStream()}
          bots={daemon.state.bots}
          terminals={daemon.state.terminals}
          onBack={props.onBack}
          onSegmentChange={(seg) => props.setSwipeBack(seg === "chat")}
          onRefreshRoom={room.reload}
          onRoomUpdated={(updated) => daemon.update((d) => upsertRoom(d, updated))}
          onDeleteRoom={async () => {
            try {
              await deleteRoom(rm());
            } catch (err) {
              toasts.error(err instanceof Error ? err.message : String(err));
              throw err;
            }
          }}
          onOpenBotsManager={props.onOpenBotsManager}
          onTerminalCreated={(t) => daemon.update((d) => upsertTerminal(d, t))}
          onError={toasts.error}
        />
      )}
    </Show>
  );
}

export function App() {
  const daemon = useDaemon();
  const toasts = useToasts();
  const nav = useNavigation();
  const s = daemon.state;
  const api = daemon.api;

  const [moreSection, setMoreSection] = createSignal<MoreSection>("menu");
  const [selectedPrId, setSelectedPrId] = createSignal<string | null>(null);
  const [fullscreenTerminal, setFullscreenTerminal] = createSignal<TerminalSummary | null>(null);
  const [botsManagerOpen, setBotsManagerOpen] = createSignal(false);

  let ignoreNextPopstate = false;
  let baseLayerEl: HTMLDivElement | undefined;
  let scrimEl: HTMLDivElement | undefined;

  const currentTab = () => (nav.view() ?? "sessions") as MobileTab;
  const showError = toasts.error;

  // Pushed screens get a history entry so the system back gesture closes them. Sessions and
  // rooms do this through the navigation.
  function pushHistoryView(kind: HistoryViewKind) {
    try {
      const current = window.history.state as { sentinelNav?: string } | null;
      if (current?.sentinelNav === kind) return;
      window.history.pushState({ sentinelNav: kind }, "");
    } catch {
      // history can be unavailable in restricted contexts
    }
  }

  function popHistoryIfMatches(kind: HistoryViewKind) {
    try {
      const current = window.history.state as { sentinelNav?: string } | null;
      if (current?.sentinelNav === kind) {
        ignoreNextPopstate = true;
        window.history.back();
      }
    } catch {
      // history can be unavailable in restricted contexts
    }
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

  // Parallax of the shell under the full-screen terminal while it is swiped away.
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
    baseLayerEl.style.transition = isSnapping ? "transform 200ms cubic-bezier(0.22, 1, 0.36, 1)" : "none";
    baseLayerEl.style.transform = `translate3d(${-20 * (1 - clamped)}%, 0, 0)`;
    scrimEl.style.transition = isSnapping ? "opacity 200ms cubic-bezier(0.22, 1, 0.36, 1)" : "none";
    scrimEl.style.opacity = String(1 - clamped);
  }

  const openSession = (id: string) => nav.select({ kind: "session", id });

  function handleSelectHost(host: HostTarget) {
    daemon.setActiveHost(host);
    nav.select(null, { replace: true });
    setSelectedPrId(null);
    setFullscreenTerminal(null);
  }

  onCleanup(
    nav.onDeepLink((link) => {
      switch (link.kind) {
        case "session":
        case "room":
          setFullscreenTerminal(null);
          return false;
        case "view": {
          const section = MORE_SECTIONS.find((m) => m === link.view);
          if (section) {
            nav.navigate("more");
            navigateMoreSection(section);
            return true;
          }
          if (link.view === "prs" && link.rest[0]) {
            nav.navigate("prs");
            navigatePrDetail(link.rest[0]);
            return true;
          }
          return false;
        }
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
      else if (currentTab() === "more" && moreSection() !== "menu") setMoreSection("menu");
      else if (currentTab() === "prs" && selectedPrId()) setSelectedPrId(null);
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  });

  const slots: FeatureSlots = {
    renderDiff: (p) => (
      <MobileDiffViewer sessionId={p.session.id} cwd={p.session.cwd} prId={p.prId} refreshTrigger={p.refreshTick} onError={showError} />
    ),
    renderTerminal: (p) => <MobileTerminalPane terminalId={p.terminalId} />,
    rooms: {
      renderDetail: (p) => (
        <RoomDetailPane
          roomId={p.roomId}
          onBack={p.onBack}
          setSwipeBack={p.setSwipeBack}
          onOpenBotsManager={() => setBotsManagerOpen(true)}
        />
      ),
      openBotsManager: () => setBotsManagerOpen(true),
    },
    onTerminalCreated: openFullscreenTerminal,
  };

  const cwdHint = () => {
    const sel = nav.selection();
    if (sel?.kind === "room") return s.rooms.find((r) => r.id === sel.id)?.cwd;
    if (sel?.kind === "session") return s.sessions.find((x) => x.id === sel.id)?.cwd;
    return undefined;
  };

  function Shell() {
    const newSession = useNewSession();
    const views: ShellView[] = [
      sessionsShellView(),
      approvalsShellView(),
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
            onOpenSession={openSession}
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
            onNewSessionForCwd={(cwd) => newSession.open({ cwd, runtime: "acp" })}
            onOpenSession={openSession}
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
      <SentinelShell views={views} obscured={fullscreenTerminal() !== null} baseRef={(el) => (baseLayerEl = el)}>
        <Show when={fullscreenTerminal()}>
          {(term) => (
            <>
              <div ref={scrimEl} class="pointer-events-none absolute inset-0 z-20 bg-black/45" />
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
            </>
          )}
        </Show>

        <BotsManagerSheet
          open={botsManagerOpen()}
          onOpenChange={setBotsManagerOpen}
          bots={s.bots}
          cwdHint={cwdHint()}
          onBotsChanged={() => daemon.refreshBots()}
          onError={showError}
        />
      </SentinelShell>
    );
  }

  return (
    <SentinelFeatures slots={slots}>
      <Shell />
    </SentinelFeatures>
  );
}
