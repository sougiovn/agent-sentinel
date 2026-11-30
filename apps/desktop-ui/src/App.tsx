import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { JSX } from "@solidjs/web";
import { Resizable, ResizableHandle, ResizablePanel, Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/solid";
import {
  HostSwitcherButton,
  SentinelShell,
  useNavigation,
  useToasts,
  type ShellView,
} from "@sentinel/ui-kit/app";
import { useDaemon, useSessionDetail, upsertTerminal, type HostTarget } from "@sentinel/ui-kit/daemon";
import { useHotkeys } from "@sentinel/ui-kit/hooks";
import type { RuntimeKind } from "@sentinel/ui-kit/daemon";
import { UiButton } from "./components/ui/primitives";
import { TerminalPane } from "./components/TerminalPane";
import { NewSessionDialog } from "./components/NewSessionDialog";
import { ApprovalsInbox } from "./components/ApprovalsInbox";
import { CommandPalette } from "./components/CommandPalette";
import { RemotesDialog } from "./components/RemotesDialog";
import { SessionsView } from "./views/SessionsView";
import { PrsView } from "./views/PrsView";
import { TicketsView } from "./views/TicketsView";
import { RoutinesView } from "./views/RoutinesView";
import { ReposView } from "./views/ReposView";
import { AgentsView } from "./views/AgentsView";
import { SettingsView } from "./views/SettingsView";
import type { ActiveView } from "./ui-types";

export function App() {
  const daemon = useDaemon();
  const toasts = useToasts();
  const nav = useNavigation();
  const s = daemon.state;
  const api = daemon.api;

  const [selectedSessionId, setSelectedSessionId] = createSignal<string | null>(null);
  const [selectedPrId, setSelectedPrId] = createSignal<string | null>(null);
  const [selectedTerminalId, setSelectedTerminalId] = createSignal<string | null>(null);
  const [showTerminalDrawer, setShowTerminalDrawer] = createSignal(false);
  const [approvalsInboxOpen, setApprovalsInboxOpen] = createSignal(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = createSignal(false);
  const [remotesOpen, setRemotesOpen] = createSignal(false);
  const [newSessionOpen, setNewSessionOpen] = createSignal(false);
  const [newSessionInitialCwd, setNewSessionInitialCwd] = createSignal<string | undefined>(undefined);
  const [newSessionInitialRuntime, setNewSessionInitialRuntime] = createSignal<RuntimeKind | undefined>(undefined);

  const detail = useSessionDetail(selectedSessionId);
  const totalOpenHumanComments = createMemo(() => s.prs.reduce((acc, p) => acc + p.human_open, 0));
  const invalidRoutinesCount = createMemo(() => s.routines.filter((r) => !r.valid).length);
  const activeTerminalId = () => selectedTerminalId() ?? s.terminals[0]?.id ?? null;

  // Pick the first item whenever nothing is selected (first load, removal, host switch).
  createEffect(
    () => ({ first: s.sessions[0]?.id ?? null, sel: selectedSessionId() }),
    ({ first, sel }) => {
      if (!sel && first) setSelectedSessionId(first);
    },
  );
  createEffect(
    () => ({ first: s.prs[0]?.id ?? null, sel: selectedPrId() }),
    ({ first, sel }) => {
      if (!sel && first) setSelectedPrId(first);
    },
  );

  onCleanup(
    daemon.onEvent((ev) => {
      if (ev.type === "session_removed" && selectedSessionId() === ev.session_id) setSelectedSessionId(null);
      if (ev.type === "terminal_removed" && selectedTerminalId() === ev.terminal_id) setSelectedTerminalId(null);
    }),
  );

  onCleanup(
    nav.onDeepLink((link) => {
      if (link.kind !== "session") return false;
      jumpToSession(link.sessionId);
      return true;
    }),
  );

  useHotkeys([{ combo: "mod+k", allowInEditable: true, handler: () => setCommandPaletteOpen((v) => !v) }]);

  function navigate(view: ActiveView) {
    nav.navigate(view);
  }

  function handleSelectHost(host: HostTarget) {
    daemon.setActiveHost(host);
    setSelectedSessionId(null);
    setSelectedPrId(null);
    setSelectedTerminalId(null);
  }

  function openNewSessionDialog(cwd?: string, runtime?: RuntimeKind) {
    setNewSessionInitialCwd(cwd ?? detail.session()?.cwd ?? "~");
    setNewSessionInitialRuntime(runtime ?? "acp");
    setNewSessionOpen(true);
  }

  async function handleSpawnTerminal(cwd?: string, command?: string[], title?: string) {
    try {
      const term = await api.createTerminal({
        cwd: cwd ?? detail.session()?.cwd ?? "~",
        session_id: selectedSessionId() ?? undefined,
        command,
        title,
      });
      setSelectedTerminalId(term.id);
      setShowTerminalDrawer(true);
    } catch (err) {
      toasts.error(err instanceof Error ? err.message : String(err));
    }
  }

  function jumpToSession(sessionId: string) {
    setSelectedSessionId(sessionId);
    navigate("sessions");
  }

  function jumpToPr(prId: string) {
    setSelectedPrId(prId);
    navigate("prs");
  }

  function showTerminal(id: string) {
    setSelectedTerminalId(id);
    setShowTerminalDrawer(true);
  }

  async function handleRefreshAllPrs() {
    try {
      const res = await api.refreshPrs();
      await Promise.all([daemon.refreshPrs(), daemon.refreshTickets(), daemon.refreshStatus()]);
      if (!res.accepted && res.error) {
        toasts.error(res.error);
      } else {
        toasts.push({
          tone: "success",
          tag: "prs_refreshed",
          title: "PR & Ticket Refresh Complete",
          body: `Checked ${res.checked.length} PR(s) and ${res.tickets.length} ticket(s).`,
        });
      }
    } catch (err) {
      toasts.error(err instanceof Error ? err.message : String(err));
    }
  }

  const views: ShellView[] = [
    {
      id: "sessions",
      label: "Sessions",
      icon: "◈",
      badge: daemon.approvalCount,
      render: () => (
        <SessionsView
          sessions={s.sessions}
          terminals={s.terminals}
          prs={s.prs}
          tickets={s.tickets}
          selectedSessionId={selectedSessionId()}
          selectedTerminalId={selectedTerminalId()}
          selectedTimeline={detail.timeline()}
          selectedApprovals={detail.approvals()}
          onSelectSession={(id) => setSelectedSessionId(id)}
          onSelectTerminal={showTerminal}
          onOpenNewSession={(cwd) => openNewSessionDialog(cwd, "acp")}
          onSpawnTerminal={(cwd, cmd, title) => handleSpawnTerminal(cwd, cmd, title)}
          onJumpToPr={jumpToPr}
          onJumpToTickets={() => navigate("tickets")}
          onError={toasts.error}
        />
      ),
    },
    {
      id: "prs",
      label: "PRs",
      icon: "⎇",
      badge: totalOpenHumanComments,
      render: () => (
        <PrsView
          prs={s.prs}
          selectedPrId={selectedPrId()}
          onSelectPr={(id) => setSelectedPrId(id)}
          onRefreshData={async () => {
            await Promise.all([daemon.refreshPrs(), daemon.refreshStatus()]);
          }}
          onJumpToSession={jumpToSession}
          onError={toasts.error}
        />
      ),
    },
    {
      id: "tickets",
      label: "Tickets",
      icon: "✎",
      badge: () => s.tickets.length,
      badgeTone: "muted",
      render: () => (
        <TicketsView
          tickets={s.tickets}
          jiraStatus={s.status?.jira ?? null}
          onRefreshData={async () => {
            await Promise.all([daemon.refreshTickets(), daemon.refreshStatus()]);
          }}
          onJumpToSession={jumpToSession}
          onJumpToPr={jumpToPr}
          onError={toasts.error}
        />
      ),
    },
    {
      id: "routines",
      label: "Routines",
      icon: "↻",
      badge: invalidRoutinesCount,
      badgeTone: "destructive",
      render: () => (
        <RoutinesView
          routines={s.routines}
          routinesStatus={s.status?.routines ?? null}
          onRefreshData={async () => {
            await Promise.all([daemon.refreshRoutines(), daemon.refreshStatus()]);
          }}
          onJumpToSession={jumpToSession}
          onError={toasts.error}
        />
      ),
    },
    {
      id: "repos",
      label: "Repos",
      icon: "▦",
      render: () => (
        <ReposView
          repoView={s.repoView}
          onRescan={daemon.refreshRepos}
          onStartAcpSession={(cwd) => openNewSessionDialog(cwd, "acp")}
          onSpawnShell={(cwd, title) => handleSpawnTerminal(cwd, undefined, title)}
          onJumpToPr={jumpToPr}
          onJumpToTickets={() => navigate("tickets")}
          onError={toasts.error}
        />
      ),
    },
    {
      id: "agents",
      label: "Agents & Mux",
      icon: "◉",
      render: () => (
        <AgentsView
          onAttachedTerminal={(term) => {
            daemon.update((d) => upsertTerminal(d, term));
            showTerminal(term.id);
          }}
          onConfigUpdated={daemon.refreshStatus}
          onError={toasts.error}
        />
      ),
    },
    {
      id: "settings",
      label: "Settings",
      icon: "⚙",
      render: () => (
        <SettingsView
          configError={s.status?.config_error ?? null}
          onConfigSaved={async () => {
            await Promise.all([daemon.refreshStatus(), daemon.refreshRepos(), daemon.refreshRoutines()]);
          }}
        />
      ),
    },
  ];

  const actions = (
    <>
      <Show when={daemon.approvalCount() > 0}>
        <button
          type="button"
          onClick={() => setApprovalsInboxOpen(true)}
          title="Open Global Approvals Inbox"
          class="inline-flex h-7 items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/15 px-2.5 text-xs font-medium text-amber-300 transition-colors hover:bg-amber-500/25 cursor-pointer"
        >
          <span class="h-1.5 w-1.5 rounded-full bg-amber-400 animate-pulse" />
          <span>
            {daemon.approvalCount()} {daemon.approvalCount() === 1 ? "Approval" : "Approvals"}
          </span>
        </button>
      </Show>
      <button
        type="button"
        title="Command Palette (Cmd/Ctrl+K)"
        onClick={() => setCommandPaletteOpen(true)}
        class="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background/70 px-2 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground cursor-pointer"
      >
        <span>⌘K</span>
      </button>
      <UiButton variant="outline" size="sm" onClick={() => setShowTerminalDrawer((v) => !v)}>
        {showTerminalDrawer() ? `Hide Terminal (${s.terminals.length})` : `Terminal (${s.terminals.length})`}
      </UiButton>
      <UiButton variant="secondary" size="sm" onClick={() => handleSpawnTerminal()}>
        + Shell
      </UiButton>
      <UiButton variant="default" size="sm" onClick={() => openNewSessionDialog()}>
        + New Session
      </UiButton>
    </>
  );

  const withTerminalDrawer = (content: JSX.Element) => (
    <Resizable orientation="vertical" class="flex h-full flex-col">
      <ResizablePanel defaultSize={showTerminalDrawer() ? 65 : 100} minSize={25}>
        <div class="h-full w-full overflow-hidden">{content}</div>
      </ResizablePanel>
      <Show when={showTerminalDrawer()}>
        <ResizableHandle class="h-1 cursor-row-resize bg-border hover:bg-ring transition-colors" />
        <ResizablePanel defaultSize={35} minSize={15}>
          <div class="flex h-full flex-col overflow-hidden bg-[#0c0d10]">
            <Show
              when={s.terminals.length > 0}
              fallback={
                <div class="flex flex-1 items-center justify-center gap-3 text-xs text-muted-foreground">
                  <span>No embedded terminal open.</span>
                  <UiButton size="sm" variant="secondary" onClick={() => handleSpawnTerminal()}>
                    + Launch Shell
                  </UiButton>
                </div>
              }
            >
              <Tabs value={activeTerminalId()} onValueChange={(v) => setSelectedTerminalId(v)} class="flex h-full flex-col">
                <TabsList class="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border bg-card px-2 py-1">
                  <For each={s.terminals} keyed={(t) => t.id}>
                    {(term) => (
                      <div class="flex items-center">
                        <TabsTab
                          value={term().id}
                          class="rounded px-2.5 py-1 font-mono text-[11px] text-muted-foreground transition-colors data-[selected]:bg-accent data-[selected]:text-foreground cursor-pointer"
                        >
                          {term().title}
                        </TabsTab>
                        <button
                          type="button"
                          title="Close terminal"
                          onClick={() => void api.killTerminal(term().id)}
                          class="ml-0.5 rounded px-1 text-[11px] text-muted-foreground hover:bg-destructive/20 hover:text-red-400 cursor-pointer"
                        >
                          ×
                        </button>
                      </div>
                    )}
                  </For>
                  <div class="ml-auto flex items-center gap-1">
                    <UiButton size="sm" variant="ghost" onClick={() => handleSpawnTerminal()}>
                      + Tab
                    </UiButton>
                    <UiButton size="sm" variant="ghost" onClick={() => setShowTerminalDrawer(false)}>
                      Hide
                    </UiButton>
                  </div>
                </TabsList>
                <For each={s.terminals} keyed={(t) => t.id}>
                  {(term) => (
                    <TabsPanel value={term().id} class="min-h-0 flex-1 data-[hidden]:hidden">
                      <Show when={activeTerminalId() === term().id}>
                        <TerminalPane terminalId={term().id} />
                      </Show>
                    </TabsPanel>
                  )}
                </For>
              </Tabs>
            </Show>
          </div>
        </ResizablePanel>
      </Show>
    </Resizable>
  );

  return (
    <SentinelShell
      views={views}
      actions={actions}
      hostSwitcher={<HostSwitcherButton class="w-full" onClick={() => setRemotesOpen(true)} />}
      renderMain={withTerminalDrawer}
    >
      <NewSessionDialog
        open={newSessionOpen()}
        onOpenChange={(o) => setNewSessionOpen(o)}
        availableAgents={s.status?.available_agents ?? []}
        initialCwd={newSessionInitialCwd()}
        initialRuntime={newSessionInitialRuntime()}
        onCreatedSession={(created) => jumpToSession(created.id)}
        onCreatedTerminal={(term) => showTerminal(term.id)}
        onError={toasts.error}
      />

      <ApprovalsInbox
        open={approvalsInboxOpen()}
        onOpenChange={(o) => setApprovalsInboxOpen(o)}
        approvals={daemon.approvals()}
        sessions={s.sessions}
        onJumpToSession={jumpToSession}
        onError={toasts.error}
      />

      <CommandPalette
        open={commandPaletteOpen()}
        onOpenChange={(o) => setCommandPaletteOpen(o)}
        sessions={s.sessions}
        terminals={s.terminals}
        showTerminalDrawer={showTerminalDrawer()}
        pendingApprovalsCount={daemon.approvalCount()}
        onNavigate={navigate}
        onSelectSession={jumpToSession}
        onSelectTerminal={showTerminal}
        onNewAcpSession={() => openNewSessionDialog(undefined, "acp")}
        onNewShell={() => void handleSpawnTerminal()}
        onRefreshAllPrs={() => void handleRefreshAllPrs()}
        onToggleTerminalDrawer={() => setShowTerminalDrawer((v) => !v)}
        onOpenApprovalsInbox={() => setApprovalsInboxOpen(true)}
        onOpenRemotes={() => setRemotesOpen(true)}
        activeHostName={daemon.activeHost().name}
      />

      <RemotesDialog
        open={remotesOpen()}
        onOpenChange={(o) => setRemotesOpen(o)}
        activeHostId={daemon.activeHost().id}
        remotes={daemon.remotes()}
        onRemotesChanged={daemon.setRemotes}
        onSelectHost={handleSelectHost}
        onError={toasts.error}
      />
    </SentinelShell>
  );
}
