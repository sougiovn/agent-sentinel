import {
  For,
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
  Resizable,
  ResizableHandle,
  ResizablePanel,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
} from "@ui-sdk/solid";
import { api, setActiveHost, wsUrl, type ActiveHostTarget } from "./lib/api";
import type {
  ActiveView,
  DaemonEvent,
  DaemonStatus,
  PendingApproval,
  PrListEntry,
  RemoteHostStatus,
  RepoView,
  RoutineListEntry,
  RuntimeKind,
  SessionSummary,
  TerminalSummary,
  TicketRow,
  TimelineItem,
} from "./lib/types";
import { Badge, UiButton } from "./components/ui/primitives";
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

interface ToastNotice {
  id: string;
  event: string;
  title: string;
  body: string;
  session_id: string | null;
  url: string | null;
  ts: number;
}

export function App() {
  const [activeView, setActiveView] = createSignal<ActiveView>("sessions");
  const [daemonStatus, setDaemonStatus] = createSignal<DaemonStatus | null>(null);
  const [wsConnected, setWsConnected] = createSignal(false);
  const [globalError, setGlobalError] = createSignal<string | null>(null);

  const [store, setStore] = createStore<{
    sessions: SessionSummary[];
    terminals: TerminalSummary[];
    timelines: Record<string, TimelineItem[]>;
    approvals: Record<string, PendingApproval[]>;
    prs: PrListEntry[];
    tickets: TicketRow[];
    routines: RoutineListEntry[];
    repoView: RepoView | null;
  }>({
    sessions: [],
    terminals: [],
    timelines: {},
    approvals: {},
    prs: [],
    tickets: [],
    routines: [],
    repoView: null,
  });

  const [selectedSessionId, setSelectedSessionId] = createSignal<string | null>(null);
  const [selectedPrId, setSelectedPrId] = createSignal<string | null>(null);
  const [selectedTerminalId, setSelectedTerminalId] = createSignal<string | null>(null);
  const [showTerminalDrawer, setShowTerminalDrawer] = createSignal(false);

  // Global Approvals Inbox, Command Palette, Multi-Host & Notifications state
  const [approvalsInboxOpen, setApprovalsInboxOpen] = createSignal(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = createSignal(false);
  const [remotesOpen, setRemotesOpen] = createSignal(false);
  const [activeHostId, setActiveHostId] = createSignal<string>("local");
  const [activeHostName, setActiveHostName] = createSignal<string>("Local");
  const [remotes, setRemotes] = createSignal<RemoteHostStatus[]>([]);
  const [toasts, setToasts] = createSignal<ToastNotice[]>([]);
  const [notifPermission, setNotifPermission] = createSignal<NotificationPermission | "unsupported">(
    typeof Notification !== "undefined" ? Notification.permission : "unsupported",
  );
  const toastTimers = new Map<string, number>();

  // Shared New Session Dialog state
  const [newSessionOpen, setNewSessionOpen] = createSignal(false);
  const [newSessionInitialCwd, setNewSessionInitialCwd] = createSignal<string | undefined>(
    undefined,
  );
  const [newSessionInitialRuntime, setNewSessionInitialRuntime] = createSignal<
    RuntimeKind | undefined
  >(undefined);

  const selectedSession = createMemo(
    () => store.sessions.find((s) => s.id === selectedSessionId()) ?? null,
  );
  const selectedTimeline = createMemo(() => {
    const id = selectedSessionId();
    return id ? (store.timelines[id] ?? []) : [];
  });
  const selectedApprovals = createMemo(() => {
    const id = selectedSessionId();
    return id ? (store.approvals[id] ?? []) : [];
  });

  const allPendingApprovals = createMemo(() => {
    const list: PendingApproval[] = [];
    for (const arr of Object.values(store.approvals)) {
      if (arr) list.push(...arr);
    }
    list.sort((a, b) => a.created_at_ms - b.created_at_ms);
    return list;
  });

  const totalPendingApprovals = createMemo(() =>
    Math.max(
      allPendingApprovals().length,
      store.sessions.reduce((acc, s) => acc + s.pending_approvals, 0),
    ),
  );
  const totalOpenHumanComments = createMemo(() =>
    store.prs.reduce((acc, p) => acc + p.human_open, 0),
  );
  const invalidRoutinesCount = createMemo(
    () => store.routines.filter((r) => !r.valid).length,
  );

  async function refreshStatus() {
    try {
      const st = await api.status();
      setDaemonStatus(st);
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : String(err));
    }
  }

  async function refreshPrs() {
    try {
      const prs = await api.listPrs();
      setStore((s) => {
        s.prs = prs;
      });
      if (!selectedPrId() && prs.length > 0) {
        setSelectedPrId(prs[0]!.id);
      }
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : String(err));
    }
  }

  async function refreshTickets() {
    try {
      const tickets = await api.listTickets();
      setStore((s) => {
        s.tickets = tickets;
      });
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : String(err));
    }
  }

  async function refreshRoutines() {
    try {
      const routines = await api.listRoutines();
      setStore((s) => {
        s.routines = routines;
      });
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : String(err));
    }
  }

  async function refreshRepos() {
    try {
      const repoView = await api.listRepos();
      setStore((s) => {
        s.repoView = repoView;
      });
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : String(err));
    }
  }

  function dismissToast(id: string) {
    const timer = toastTimers.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimers.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }

  function pushToast(ev: {
    event: string;
    title: string;
    body: string;
    session_id: string | null;
    url: string | null;
  }) {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const toast: ToastNotice = {
      id,
      event: ev.event,
      title: ev.title,
      body: ev.body,
      session_id: ev.session_id,
      url: ev.url,
      ts: Date.now(),
    };
    setToasts((prev) => [...prev.slice(-4), toast]);
    const timer = window.setTimeout(() => dismissToast(id), 6500);
    toastTimers.set(id, timer);
  }

  async function handleRequestNotificationPermission() {
    if (typeof Notification === "undefined") return;
    try {
      const result = await Notification.requestPermission();
      setNotifPermission(result);
    } catch {
      // Ignore permission request errors in restricted contexts
    }
  }

  async function refreshAll() {
    try {
      const [status, sessions, approvals, terminals, prs, tickets, routines, repoView] =
        await Promise.all([
          api.status(),
          api.listSessions(),
          api.listApprovals(),
          api.listTerminals(),
          api.listPrs(),
          api.listTickets(),
          api.listRoutines(),
          api.listRepos(),
        ]);
      setDaemonStatus(status);
      const approvalsBySession: Record<string, PendingApproval[]> = {};
      for (const a of approvals) {
        (approvalsBySession[a.session_id] ??= []).push(a);
      }
      setStore((s) => {
        s.sessions = sessions;
        s.approvals = approvalsBySession;
        s.terminals = terminals;
        s.prs = prs;
        s.tickets = tickets;
        s.routines = routines;
        s.repoView = repoView;
      });
      if (!selectedSessionId() && sessions.length > 0) {
        setSelectedSessionId(sessions[0]!.id);
      }
      if (!selectedPrId() && prs.length > 0) {
        setSelectedPrId(prs[0]!.id);
      }
      if (!selectedTerminalId() && terminals.length > 0) {
        setSelectedTerminalId(terminals[0]!.id);
      }
      setGlobalError(null);
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : String(err));
    }
  }

  // Load full timeline when selecting a session
  createEffect(
    () => selectedSessionId(),
    (sid) => {
      if (!sid) return;
      void api
        .getSession(sid)
        .then((detail) => {
          setStore((s) => {
            s.timelines[sid] = detail.timeline;
            s.approvals[sid] = detail.approvals;
          });
        })
        .catch((err) => {
          setGlobalError(err instanceof Error ? err.message : String(err));
        });
    },
  );

  // Global Cmd/Ctrl+K shortcut, initial remote hosts probe & toast timer cleanup
  onSettled(() => {
    void api
      .listRemotes()
      .then((list) => setRemotes(list))
      .catch(() => {
        // Ignore if local daemon does not expose remotes yet
      });

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCommandPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      for (const timer of toastTimers.values()) {
        window.clearTimeout(timer);
      }
      toastTimers.clear();
    };
  });

  function handleSelectHost(host: ActiveHostTarget) {
    setActiveHost(host);
    setWsConnected(false);
    setDaemonStatus(null);
    setGlobalError(null);
    setSelectedSessionId(null);
    setSelectedPrId(null);
    setSelectedTerminalId(null);
    setStore((s) => {
      s.sessions = [];
      s.terminals = [];
      s.timelines = {};
      s.approvals = {};
      s.prs = [];
      s.tickets = [];
      s.routines = [];
      s.repoView = null;
    });
    setActiveHostName(host.name);
    setActiveHostId(host.id);
  }

  // Connect global daemon event WebSocket reactively whenever activeHostId changes
  createEffect(
    () => activeHostId(),
    () => {
      let closed = false;
      let ws: WebSocket | null = null;
      let retryTimer: number | null = null;

      setWsConnected(false);

      const connect = () => {
        if (closed) return;
        const socket = new WebSocket(wsUrl("/ws"));
        ws = socket;
        socket.onopen = () => {
          if (closed) return;
          setWsConnected(true);
          void refreshAll();
        };
        socket.onmessage = (ev) => {
          if (closed || typeof ev.data !== "string") return;
          const event = JSON.parse(ev.data) as DaemonEvent;
          applyDaemonEvent(event);
        };
        socket.onclose = () => {
          if (closed) return;
          setWsConnected(false);
          retryTimer = window.setTimeout(connect, 1500);
        };
      };

      void refreshAll();
      connect();

      return () => {
        closed = true;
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
          delete s.approvals[ev.session_id];
        });
        if (selectedSessionId() === ev.session_id) {
          setSelectedSessionId(null);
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
        if (selectedTerminalId() === ev.terminal_id) {
          setSelectedTerminalId(store.terminals[0]?.id ?? null);
        }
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
      case "notification":
        pushToast(ev);
        if (typeof Notification !== "undefined" && Notification.permission === "granted") {
          try {
            const notif = new Notification(ev.title, { body: ev.body });
            notif.onclick = () => {
              window.focus();
              if (ev.session_id) {
                jumpToSession(ev.session_id);
              } else if (ev.url) {
                window.open(ev.url, "_blank", "noopener,noreferrer");
              }
            };
          } catch {
            // Ignore Web Notification failures in unsupported environments
          }
        }
        break;
      case "hello":
        break;
    }
  }

  function openNewSessionDialog(cwd?: string, runtime?: RuntimeKind) {
    setNewSessionInitialCwd(cwd ?? selectedSession()?.cwd ?? "/home/user/repos/agent-sentinel");
    setNewSessionInitialRuntime(runtime ?? "acp");
    setNewSessionOpen(true);
  }

  async function handleSpawnTerminal(cwd?: string, command?: string[], title?: string) {
    try {
      const targetCwd = cwd ?? selectedSession()?.cwd ?? "/home/user/repos/agent-sentinel";
      const term = await api.createTerminal({
        cwd: targetCwd,
        session_id: selectedSessionId() ?? undefined,
        command,
        title,
      });
      setSelectedTerminalId(term.id);
      setShowTerminalDrawer(true);
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : String(err));
    }
  }

  function jumpToSession(sessionId: string) {
    setSelectedSessionId(sessionId);
    setActiveView("sessions");
  }

  function jumpToPr(prId: string) {
    setSelectedPrId(prId);
    setActiveView("prs");
  }

  async function handleRefreshAllPrs() {
    try {
      const res = await api.refreshPrs();
      await Promise.all([refreshPrs(), refreshTickets(), refreshStatus()]);
      if (!res.accepted && res.error) {
        setGlobalError(res.error);
      } else {
        pushToast({
          event: "prs_refreshed",
          title: "PR & Ticket Refresh Complete",
          body: `Checked ${res.checked.length} PR(s) and ${res.tickets.length} ticket(s).`,
          session_id: null,
          url: null,
        });
      }
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : String(err));
    }
  }

  const navItems: Array<{ id: ActiveView; label: string }> = [
    { id: "sessions", label: "Sessions" },
    { id: "prs", label: "PRs" },
    { id: "tickets", label: "Tickets" },
    { id: "routines", label: "Routines" },
    { id: "repos", label: "Repos" },
    { id: "agents", label: "Agents & Mux" },
    { id: "settings", label: "Settings" },
  ];

  return (
    <div class="flex h-screen w-screen flex-col overflow-hidden bg-background text-foreground">
      {/* Top Header & Navigation */}
      <header class="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-3">
        <div class="flex min-w-0 items-center gap-3">
          <div class="flex items-center gap-2 shrink-0">
            <div class="flex h-6 w-6 items-center justify-center rounded-md bg-primary text-xs font-bold text-primary-foreground">
              S
            </div>
            <span class="text-sm font-semibold tracking-tight">Agent Sentinel</span>
            <Badge variant={wsConnected() ? "success" : "destructive"}>
              <span
                class={[
                  "h-1.5 w-1.5 rounded-full",
                  wsConnected() ? "bg-emerald-400" : "bg-red-400",
                ]}
              />
              {wsConnected() ? `pid ${daemonStatus()?.pid ?? "..."}` : "offline"}
            </Badge>
            <button
              type="button"
              onClick={() => setRemotesOpen(true)}
              title="Switch active daemon host or manage remote hosts"
              class={[
                "inline-flex h-6 items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition-colors cursor-pointer",
                activeHostId() === "local"
                  ? "border-border bg-background/70 text-muted-foreground hover:bg-accent hover:text-foreground"
                  : "border-amber-500/45 bg-amber-500/15 text-amber-300 hover:bg-amber-500/25",
              ]}
            >
              <span
                class={[
                  "h-1.5 w-1.5 rounded-full",
                  activeHostId() === "local" ? "bg-sky-400" : "bg-amber-400",
                ]}
              />
              <span class="max-w-28 truncate">{activeHostName()}</span>
              <Show when={remotes().length > 0}>
                <span class="rounded bg-background/60 px-1 font-mono text-[10px] opacity-80">
                  +{remotes().length}
                </span>
              </Show>
              <span class="text-[9px] opacity-70">▾</span>
            </button>
          </div>

          <nav class="flex items-center gap-1 overflow-x-auto">
            <For each={navItems}>
              {(item) => (
                <button
                  type="button"
                  onClick={() => setActiveView(item.id)}
                  class={[
                    "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer",
                    activeView() === item.id
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground",
                  ]}
                >
                  <span>{item.label}</span>
                  <Show when={item.id === "sessions" && store.sessions.length > 0}>
                    <span class="rounded bg-background/80 px-1 font-mono text-[10px] text-muted-foreground">
                      {store.sessions.length}
                    </span>
                  </Show>
                  <Show when={item.id === "sessions" && totalPendingApprovals() > 0}>
                    <Badge variant="warning">{totalPendingApprovals()}</Badge>
                  </Show>
                  <Show when={item.id === "prs" && store.prs.length > 0}>
                    <span class="rounded bg-background/80 px-1 font-mono text-[10px] text-muted-foreground">
                      {store.prs.length}
                    </span>
                  </Show>
                  <Show when={item.id === "prs" && totalOpenHumanComments() > 0}>
                    <Badge variant="warning">{totalOpenHumanComments()}</Badge>
                  </Show>
                  <Show when={item.id === "tickets" && store.tickets.length > 0}>
                    <span class="rounded bg-background/80 px-1 font-mono text-[10px] text-muted-foreground">
                      {store.tickets.length}
                    </span>
                  </Show>
                  <Show when={item.id === "routines" && invalidRoutinesCount() > 0}>
                    <Badge variant="destructive">{invalidRoutinesCount()}</Badge>
                  </Show>
                </button>
              )}
            </For>
          </nav>
        </div>

        <div class="flex shrink-0 items-center gap-1.5">
          <Show when={totalPendingApprovals() > 0}>
            <button
              type="button"
              onClick={() => setApprovalsInboxOpen(true)}
              title="Open Global Approvals Inbox"
              class="inline-flex h-7 items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/15 px-2.5 text-xs font-medium text-amber-300 transition-colors hover:bg-amber-500/25 cursor-pointer"
            >
              <span class="h-1.5 w-1.5 rounded-full bg-amber-400 animate-pulse" />
              <span>
                {totalPendingApprovals()}{" "}
                {totalPendingApprovals() === 1 ? "Approval" : "Approvals"}
              </span>
            </button>
          </Show>
          <Show when={notifPermission() === "default"}>
            <UiButton
              variant="ghost"
              size="icon"
              title="Enable desktop notifications"
              onClick={() => void handleRequestNotificationPermission()}
            >
              <span aria-hidden="true" class="text-xs">
                🔔
              </span>
            </UiButton>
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
            {showTerminalDrawer()
              ? `Hide Terminal (${store.terminals.length})`
              : `Terminal (${store.terminals.length})`}
          </UiButton>
          <UiButton variant="secondary" size="sm" onClick={() => handleSpawnTerminal()}>
            + Shell
          </UiButton>
          <UiButton variant="default" size="sm" onClick={() => openNewSessionDialog()}>
            + New Session
          </UiButton>
        </div>
      </header>

      <Show when={globalError()}>
        {(err) => (
          <div class="flex shrink-0 items-center justify-between border-b border-red-500/30 bg-red-500/10 px-3 py-1.5 text-xs text-red-300">
            <span>{err()}</span>
            <button
              type="button"
              class="text-red-200 underline hover:text-white cursor-pointer"
              onClick={() => setGlobalError(null)}
            >
              dismiss
            </button>
          </div>
        )}
      </Show>

      {/* Main Content + Resizable Terminal Drawer */}
      <main class="flex min-h-0 flex-1 flex-col overflow-hidden">
        <Resizable orientation="vertical" class="flex h-full flex-col">
          {/* Active View Pane */}
          <ResizablePanel defaultSize={showTerminalDrawer() ? 65 : 100} minSize={25}>
            <div class="h-full w-full overflow-hidden">
              <Switch>
                <Match when={activeView() === "sessions"}>
                  <SessionsView
                    sessions={store.sessions}
                    terminals={store.terminals}
                    prs={store.prs}
                    tickets={store.tickets}
                    selectedSessionId={selectedSessionId()}
                    selectedTerminalId={selectedTerminalId()}
                    selectedTimeline={selectedTimeline()}
                    selectedApprovals={selectedApprovals()}
                    onSelectSession={(id) => setSelectedSessionId(id)}
                    onSelectTerminal={(id) => {
                      setSelectedTerminalId(id);
                      setShowTerminalDrawer(true);
                    }}
                    onOpenNewSession={(cwd) => openNewSessionDialog(cwd, "acp")}
                    onSpawnTerminal={(cwd, cmd, title) => handleSpawnTerminal(cwd, cmd, title)}
                    onJumpToPr={jumpToPr}
                    onJumpToTickets={() => setActiveView("tickets")}
                    onError={(msg) => setGlobalError(msg)}
                  />
                </Match>
                <Match when={activeView() === "prs"}>
                  <PrsView
                    prs={store.prs}
                    selectedPrId={selectedPrId()}
                    onSelectPr={(id) => setSelectedPrId(id)}
                    onRefreshData={async () => {
                      await Promise.all([refreshPrs(), refreshStatus()]);
                    }}
                    onJumpToSession={jumpToSession}
                    onError={(msg) => setGlobalError(msg)}
                  />
                </Match>
                <Match when={activeView() === "tickets"}>
                  <TicketsView
                    tickets={store.tickets}
                    jiraStatus={daemonStatus()?.jira ?? null}
                    onRefreshData={async () => {
                      await Promise.all([refreshTickets(), refreshStatus()]);
                    }}
                    onJumpToSession={jumpToSession}
                    onJumpToPr={jumpToPr}
                    onError={(msg) => setGlobalError(msg)}
                  />
                </Match>
                <Match when={activeView() === "routines"}>
                  <RoutinesView
                    routines={store.routines}
                    routinesStatus={daemonStatus()?.routines ?? null}
                    onRefreshData={async () => {
                      await Promise.all([refreshRoutines(), refreshStatus()]);
                    }}
                    onJumpToSession={jumpToSession}
                    onError={(msg) => setGlobalError(msg)}
                  />
                </Match>
                <Match when={activeView() === "repos"}>
                  <ReposView
                    repoView={store.repoView}
                    onRescan={refreshRepos}
                    onStartAcpSession={(cwd) => openNewSessionDialog(cwd, "acp")}
                    onSpawnShell={(cwd, title) => handleSpawnTerminal(cwd, undefined, title)}
                    onJumpToPr={jumpToPr}
                    onJumpToTickets={() => setActiveView("tickets")}
                    onError={(msg) => setGlobalError(msg)}
                  />
                </Match>
                <Match when={activeView() === "agents"}>
                  <AgentsView
                    onAttachedTerminal={(term) => {
                      setStore((s) => {
                        if (!s.terminals.some((t) => t.id === term.id)) {
                          s.terminals.push(term);
                        }
                      });
                      setSelectedTerminalId(term.id);
                      setShowTerminalDrawer(true);
                    }}
                    onConfigUpdated={async () => {
                      await refreshStatus();
                    }}
                    onError={(msg) => setGlobalError(msg)}
                  />
                </Match>
                <Match when={activeView() === "settings"}>
                  <SettingsView
                    configError={daemonStatus()?.config_error ?? null}
                    onConfigSaved={async () => {
                      await Promise.all([refreshStatus(), refreshRepos(), refreshRoutines()]);
                    }}
                  />
                </Match>
              </Switch>
            </div>
          </ResizablePanel>

          {/* Toggleable Resizable libghostty-vt Terminal Drawer */}
          <Show when={showTerminalDrawer()}>
            <ResizableHandle class="h-1 cursor-row-resize bg-border hover:bg-ring transition-colors" />
            <ResizablePanel defaultSize={35} minSize={15}>
              <div class="flex h-full flex-col overflow-hidden bg-[#0c0d10]">
                <Show
                  when={store.terminals.length > 0}
                  fallback={
                    <div class="flex flex-1 items-center justify-center gap-3 text-xs text-muted-foreground">
                      <span>No embedded terminal open.</span>
                      <UiButton size="sm" variant="secondary" onClick={() => handleSpawnTerminal()}>
                        + Launch Shell
                      </UiButton>
                    </div>
                  }
                >
                  <Tabs
                    value={selectedTerminalId() ?? store.terminals[0]?.id ?? null}
                    onValueChange={(v) => setSelectedTerminalId(v)}
                    class="flex h-full flex-col"
                  >
                    <TabsList class="flex shrink-0 items-center gap-1 border-b border-border bg-card px-2 py-1 overflow-x-auto">
                      <For each={store.terminals} keyed={(t) => t.id}>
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
                        <UiButton
                          size="sm"
                          variant="ghost"
                          onClick={() => handleSpawnTerminal()}
                        >
                          + Tab
                        </UiButton>
                        <UiButton
                          size="sm"
                          variant="ghost"
                          onClick={() => setShowTerminalDrawer(false)}
                        >
                          Hide
                        </UiButton>
                      </div>
                    </TabsList>

                    <For each={store.terminals} keyed={(t) => t.id}>
                      {(term) => (
                        <TabsPanel
                          value={term().id}
                          class="min-h-0 flex-1 data-[hidden]:hidden"
                        >
                          <Show when={(selectedTerminalId() ?? store.terminals[0]?.id) === term().id}>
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
      </main>

      {/* Shared New Agent Session Dialog */}
      <NewSessionDialog
        open={newSessionOpen()}
        onOpenChange={(o) => setNewSessionOpen(o)}
        availableAgents={daemonStatus()?.available_agents ?? []}
        initialCwd={newSessionInitialCwd()}
        initialRuntime={newSessionInitialRuntime()}
        onCreatedSession={(created) => {
          setSelectedSessionId(created.id);
          setActiveView("sessions");
        }}
        onCreatedTerminal={(term) => {
          setSelectedTerminalId(term.id);
          setShowTerminalDrawer(true);
        }}
        onError={(msg) => setGlobalError(msg)}
      />

      {/* Global Approvals Inbox */}
      <ApprovalsInbox
        open={approvalsInboxOpen()}
        onOpenChange={(o) => setApprovalsInboxOpen(o)}
        approvals={allPendingApprovals()}
        sessions={store.sessions}
        onJumpToSession={jumpToSession}
        onError={(msg) => setGlobalError(msg)}
      />

      {/* Command Palette (Cmd/Ctrl+K) */}
      <CommandPalette
        open={commandPaletteOpen()}
        onOpenChange={(o) => setCommandPaletteOpen(o)}
        sessions={store.sessions}
        terminals={store.terminals}
        showTerminalDrawer={showTerminalDrawer()}
        pendingApprovalsCount={totalPendingApprovals()}
        onNavigate={(view) => setActiveView(view)}
        onSelectSession={jumpToSession}
        onSelectTerminal={(id) => {
          setSelectedTerminalId(id);
          setShowTerminalDrawer(true);
        }}
        onNewAcpSession={() => openNewSessionDialog(undefined, "acp")}
        onNewShell={() => void handleSpawnTerminal()}
        onRefreshAllPrs={() => void handleRefreshAllPrs()}
        onToggleTerminalDrawer={() => setShowTerminalDrawer((v) => !v)}
        onOpenApprovalsInbox={() => setApprovalsInboxOpen(true)}
        onOpenRemotes={() => setRemotesOpen(true)}
        activeHostName={activeHostName()}
      />

      {/* Multi-Host / Remote Daemons Dialog */}
      <RemotesDialog
        open={remotesOpen()}
        onOpenChange={(o) => setRemotesOpen(o)}
        activeHostId={activeHostId()}
        remotes={remotes()}
        onRemotesChanged={(list) => setRemotes(list)}
        onSelectHost={handleSelectHost}
        onError={(msg) => setGlobalError(msg)}
      />

      {/* Bottom-Right Notification Toasts */}
      <Show when={toasts().length > 0}>
        <div
          aria-live="polite"
          class="pointer-events-none fixed bottom-4 right-4 z-50 flex w-84 max-w-[calc(100vw-2rem)] flex-col gap-2"
        >
          <For each={toasts()} keyed={(t) => t.id}>
            {(toast) => (
              <div class="pointer-events-auto rounded-lg border border-border bg-card/95 p-3 shadow-xl backdrop-blur-sm">
                <div class="flex items-start justify-between gap-2">
                  <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-1.5">
                      <Badge variant="info">{toast().event}</Badge>
                      <span class="truncate text-xs font-semibold text-foreground">
                        {toast().title}
                      </span>
                    </div>
                    <Show when={toast().body}>
                      <p class="mt-1 text-xs text-muted-foreground leading-snug">
                        {toast().body}
                      </p>
                    </Show>
                  </div>
                  <button
                    type="button"
                    title="Dismiss notification"
                    onClick={() => dismissToast(toast().id)}
                    class="rounded px-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
                  >
                    ×
                  </button>
                </div>
                <Show when={toast().session_id || toast().url}>
                  <div class="mt-2 flex items-center gap-2">
                    <Show when={toast().session_id}>
                      {(sid) => (
                        <UiButton
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            jumpToSession(sid());
                            dismissToast(toast().id);
                          }}
                        >
                          Open Session
                        </UiButton>
                      )}
                    </Show>
                    <Show when={toast().url}>
                      {(url) => (
                        <a
                          href={url()}
                          target="_blank"
                          rel="noopener noreferrer"
                          class="text-[11px] font-medium text-sky-400 underline hover:text-sky-300"
                        >
                          Open Link
                        </a>
                      )}
                    </Show>
                  </div>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
