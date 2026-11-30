import { For, Match, Show, Switch, createEffect, createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";
import {
  APP_BASE,
  LOCAL_HOST_TARGET,
  api,
  getLocalToken,
  setLocalToken,
  type ActiveHostTarget,
} from "../lib/api";
import { folderName, formatRelativeTime, sessionStatusVariant } from "@sentinel/ui-kit/lib";
import {
  getExistingPushSubscription,
  isIosDevice,
  isStandalonePwa,
  isWebPushSupported,
  subscribeToWebPush,
  unsubscribeFromWebPush,
} from "../lib/push";
import type {
  AgentDiagnostic,
  DaemonStatus,
  MultiplexerInfo,
  PushVapidInfo,
  RemoteHostStatus,
  RemoteTransport,
  RepoView,
  RoutineListEntry,
  TerminalSummary,
  TicketRow,
} from "@sentinel/ui-kit/daemon";
import type { MoreSection } from "../ui-types";
import { MobileDiffViewer } from "../components/MobileDiffViewer";
import { MobileTerminalPane } from "../components/MobileTerminalPane";
import { Badge, BottomSheet, INPUT_CLS, UiButton } from "../components/ui/primitives";
import { SwipeBackView } from "../components/ui/SwipeBackView";

export function MoreTab(props: {
  section: MoreSection;
  onSectionChange: (sec: MoreSection) => void;
  daemonStatus: DaemonStatus | null;
  repoView: RepoView | null;
  tickets: TicketRow[];
  routines: RoutineListEntry[];
  remotes: RemoteHostStatus[];
  activeHostId: string;
  activeHostName: string;
  onSelectHost: (host: ActiveHostTarget) => void;
  onRemotesChanged: () => void;
  onNewSessionForCwd: (cwd: string) => void;
  onOpenSession: (sessionId: string) => void;
  onRefreshRepos: () => void;
  onRefreshTickets: () => void;
  onRefreshRoutines: () => void;
  onTokenSaved: () => void;
  onError: (msg: string) => void;
}) {
  // Repo Diff sheet
  const [diffCwd, setDiffCwd] = createSignal<string | null>(null);

  // Tickets & Routines busy
  const [checkingTickets, setCheckingTickets] = createSignal(false);
  const [runningRoutineId, setRunningRoutineId] = createSignal<string | null>(null);

  // Agents & Mux state
  const [diagnostics, setDiagnostics] = createSignal<AgentDiagnostic[]>([]);
  const [muxes, setMuxes] = createSignal<MultiplexerInfo[]>([]);
  const [loadingAgents, setLoadingAgents] = createSignal(false);
  const [installingAgent, setInstallingAgent] = createSignal<string | null>(null);
  const [attachedTerm, setAttachedTerm] = createSignal<TerminalSummary | null>(null);

  // Remotes add form
  const [addRemoteOpen, setAddRemoteOpen] = createSignal(false);
  const [remName, setRemName] = createSignal("");
  const [remTransport, setRemTransport] = createSignal<RemoteTransport>("http");
  const [remUrl, setRemUrl] = createSignal("");
  const [remSshTarget, setRemSshTarget] = createSignal("");
  const [remPort, setRemPort] = createSignal("47821");
  const [remToken, setRemToken] = createSignal("");
  const [remoteBusyId, setRemoteBusyId] = createSignal<string | null>(null);

  // Push & PWA Settings state
  const [vapidInfo, setVapidInfo] = createSignal<PushVapidInfo | null>(null);
  const [pushSubscribed, setPushSubscribed] = createSignal(false);
  const [pushBusy, setPushBusy] = createSignal(false);
  const [pushNotice, setPushNotice] = createSignal<string | null>(null);
  const [tokenInput, setTokenInput] = createSignal(getLocalToken() ?? "");
  const [tokenSavedMsg, setTokenSavedMsg] = createSignal<string | null>(null);

  const ios = isIosDevice();
  const standalone = isStandalonePwa();
  const pushSupported = isWebPushSupported();

  // Load section-specific data when entering sub-views
  createEffect(
    () => props.section,
    (sec) => {
      if (sec === "agents") {
        void loadAgentsAndMux();
      } else if (sec === "settings") {
        void loadPushStatus();
        setTokenInput(getLocalToken() ?? "");
      } else if (sec === "remotes") {
        props.onRemotesChanged();
      }
    },
  );

  async function loadAgentsAndMux() {
    setLoadingAgents(true);
    try {
      const [diag, muxList] = await Promise.all([
        api.agentDiagnostics(),
        api.listMultiplexers(),
      ]);
      setDiagnostics(diag);
      setMuxes(muxList);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingAgents(false);
    }
  }

  async function loadPushStatus() {
    try {
      const [info, sub] = await Promise.all([
        api.pushVapidKey(),
        getExistingPushSubscription(),
      ]);
      setVapidInfo(info);
      setPushSubscribed(Boolean(sub));
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleEnablePush() {
    const info = vapidInfo();
    if (!info || !info.public_key) {
      props.onError("Daemon Web Push is not enabled or missing VAPID public key.");
      return;
    }
    setPushBusy(true);
    setPushNotice(null);
    try {
      const res = await subscribeToWebPush(info.public_key);
      setPushSubscribed(true);
      setVapidInfo({ ...info, subscription_count: res.subscriptionCount });
      setPushNotice("Push notifications enabled for this device.");
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setPushBusy(false);
    }
  }

  async function handleDisablePush() {
    setPushBusy(true);
    setPushNotice(null);
    try {
      await unsubscribeFromWebPush();
      setPushSubscribed(false);
      await loadPushStatus();
      setPushNotice("Unsubscribed this device from push notifications.");
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setPushBusy(false);
    }
  }

  async function handleTestPush() {
    setPushBusy(true);
    setPushNotice(null);
    try {
      const res = await api.pushTest();
      setPushNotice(`Test sent: ${res.sent} delivered, ${res.failed} failed, ${res.pruned} pruned.`);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setPushBusy(false);
    }
  }

  function handleSaveToken() {
    setLocalToken(tokenInput().trim() || null);
    setTokenSavedMsg("Token saved — reconnecting…");
    props.onTokenSaved();
    window.setTimeout(() => setTokenSavedMsg(null), 2500);
  }

  async function handleCheckTickets() {
    setCheckingTickets(true);
    try {
      await api.checkTickets();
      props.onRefreshTickets();
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingTickets(false);
    }
  }

  async function handleDismissTicket(key: string) {
    try {
      await api.dismissTicket(key);
      props.onRefreshTickets();
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRunRoutine(id: string) {
    setRunningRoutineId(id);
    try {
      const res = await api.runRoutine(id);
      props.onRefreshRoutines();
      if (!res.ok && res.error) {
        props.onError(res.error);
      } else if (res.session_id) {
        props.onOpenSession(res.session_id);
      }
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningRoutineId(null);
    }
  }

  async function handleAttachMux(muxName: string, target?: string) {
    try {
      const term = await api.attachMultiplexer(muxName, target ? { target } : {});
      setAttachedTerm(term);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleAddRemote() {
    const name = remName().trim();
    if (!name) {
      props.onError("Remote host name is required.");
      return;
    }
    const id = name
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-|-$/g, "") || `remote-${Date.now()}`;
    setRemoteBusyId("new");
    try {
      await api.upsertRemote({
        id,
        name,
        transport: remTransport(),
        url: remTransport() === "http" ? remUrl().trim() || null : null,
        sshTarget: remTransport() === "ssh_tunnel" ? remSshTarget().trim() || null : null,
        remotePort: Number(remPort()) || 47821,
        token: remToken().trim() || null,
      });
      setAddRemoteOpen(false);
      setRemName("");
      setRemUrl("");
      setRemSshTarget("");
      setRemToken("");
      props.onRemotesChanged();
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setRemoteBusyId(null);
    }
  }

  async function handleConnectAndSwitch(remote: RemoteHostStatus) {
    setRemoteBusyId(remote.id);
    try {
      let current = remote;
      if (!current.connected || !current.effective_url) {
        current = await api.connectRemote(remote.id);
      }
      if (!current.effective_url) {
        throw new Error(current.error || "Remote did not return an effective URL");
      }
      const tokRes = await api.remoteToken(remote.id).catch(() => ({ token: null }));
      props.onRemotesChanged();
      props.onSelectHost({
        id: current.id,
        name: current.name,
        baseUrl: current.effective_url,
        token: tokRes.token,
      });
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setRemoteBusyId(null);
    }
  }

  async function handleDisconnectRemote(id: string) {
    setRemoteBusyId(id);
    try {
      await api.disconnectRemote(id);
      if (props.activeHostId === id) {
        props.onSelectHost({ ...LOCAL_HOST_TARGET });
      }
      props.onRemotesChanged();
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setRemoteBusyId(null);
    }
  }

  async function handleDeleteRemote(id: string) {
    setRemoteBusyId(id);
    try {
      await api.deleteRemote(id);
      if (props.activeHostId === id) {
        props.onSelectHost({ ...LOCAL_HOST_TARGET });
      }
      props.onRemotesChanged();
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setRemoteBusyId(null);
    }
  }

  function SubHeader(p: { title: string; right?: JSX.Element }) {
    return (
      <header class="safe-top-header border-b border-border bg-card px-2.5 pb-2.5 shrink-0">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => props.onSectionChange("menu")}
              class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-secondary text-base text-foreground active:bg-accent"
            >
              ←
            </button>
            <h1 class="truncate text-base font-bold text-foreground">{p.title}</h1>
          </div>
          {p.right}
        </div>
      </header>
    );
  }

  const menuItems: Array<{
    id: MoreSection;
    icon: string;
    title: string;
    subtitle: () => string;
    badge?: () => string | null;
  }> = [
    {
      id: "repos",
      icon: "⎇",
      title: "Repos & Worktrees",
      subtitle: () => `${props.repoView?.repos.length ?? 0} repositories`,
    },
    {
      id: "tickets",
      icon: "▤",
      title: "Tickets",
      subtitle: () => `${props.tickets.filter((t) => !t.dismissed).length} active Jira tickets`,
    },
    {
      id: "routines",
      icon: "◷",
      title: "Routines",
      subtitle: () => `${props.routines.length} scheduled agent routines`,
    },
    {
      id: "agents",
      icon: "⚙",
      title: "Agents & Mux",
      subtitle: () => "CLI/ACP diagnostics & Rex/Herdr/tmux attach",
    },
    {
      id: "remotes",
      icon: "⇄",
      title: "Remote Hosts",
      subtitle: () => `Active: ${props.activeHostName}`,
      badge: () => (props.remotes.length > 0 ? String(props.remotes.length) : null),
    },
    {
      id: "settings",
      icon: "◉",
      title: "PWA & Push Settings",
      subtitle: () => "Web Push alerts, Bearer token & daemon info",
    },
  ];

  return (
    <div class="relative flex h-full min-h-0 flex-col overflow-hidden">
      {/* TOP-LEVEL MORE MENU (kept underneath so swipe-back reveals it cleanly) */}
      <div
        aria-hidden={props.section !== "menu" ? "true" : undefined}
        class={[
          "flex h-full min-h-0 flex-col",
          props.section !== "menu" ? "pointer-events-none select-none" : "",
        ].join(" ")}
      >
        <header class="safe-top-header border-b border-border bg-card px-3.5 pb-3 shrink-0">
          <div class="flex items-center justify-between">
            <h1 class="text-lg font-bold tracking-tight text-foreground">More</h1>
            <Badge variant="secondary" class="font-mono">
              {props.activeHostName}
            </Badge>
          </div>
        </header>

        <div class="flex-1 min-h-0 overflow-y-auto scroll-touch px-3.5 py-3 space-y-2">
          <For each={menuItems}>
            {(item) => (
              <button
                type="button"
                onClick={() => props.onSectionChange(item.id)}
                class="flex w-full items-center gap-3 rounded-xl border border-border/80 bg-card p-3.5 text-left active:bg-accent"
              >
                <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-background text-base text-emerald-400">
                  {item.icon}
                </span>
                <div class="min-w-0 flex-1">
                  <div class="text-sm font-semibold text-foreground">{item.title}</div>
                  <div class="truncate text-xs text-muted-foreground">{item.subtitle()}</div>
                </div>
                <Show when={item.badge?.()}>
                  {(b) => <Badge variant="info">{b()}</Badge>}
                </Show>
                <span class="text-muted-foreground">›</span>
              </button>
            )}
          </For>

          <Show when={props.daemonStatus}>
            {(st) => (
              <div class="mt-4 rounded-xl border border-border/60 bg-card/50 p-3 text-xs text-muted-foreground flex items-center justify-between">
                <span>sentinel-daemon v{st().version}</span>
                <span class="font-mono">PID {st().pid}</span>
              </div>
            )}
          </Show>
        </div>
      </div>

      {/* SUB-SECTIONS OVERLAY WITH SWIPE-BACK */}
      <Show when={props.section !== "menu"}>
        <div class="absolute inset-0 z-10 flex flex-col">
          <SwipeBackView onBack={() => props.onSectionChange("menu")}>
            <Switch>

        {/* REPOS & WORKTREES */}
        <Match when={props.section === "repos"}>
          <SubHeader
            title="Repos & Worktrees"
            right={
              <UiButton variant="secondary" size="sm" onClick={() => props.onRefreshRepos()}>
                ↻
              </UiButton>
            }
          />
          <div class="flex-1 min-h-0 overflow-y-auto scroll-touch px-3.5 py-3 space-y-3">
            <Show
              when={(props.repoView?.repos.length ?? 0) > 0}
              fallback={
                <div class="py-14 text-center text-xs text-muted-foreground">
                  No git repositories discovered under configured repoRoots.
                </div>
              }
            >
              <For each={props.repoView?.repos ?? []} keyed={(r) => r.path}>
                {(repo) => (
                  <div class="rounded-xl border border-border bg-card p-3.5 space-y-2.5">
                    <div class="flex items-start justify-between gap-2">
                      <div class="min-w-0">
                        <div class="truncate text-sm font-semibold text-foreground">
                          {folderName(repo().path)}
                        </div>
                        <div class="truncate font-mono text-[11px] text-muted-foreground">
                          {repo().path}
                        </div>
                      </div>
                      <Badge variant="secondary">{repo().worktrees.length} wt</Badge>
                    </div>

                    <div class="space-y-2">
                      <For each={repo().worktrees} keyed={(w) => w.path}>
                        {(wt) => (
                          <div class="rounded-lg border border-border/70 bg-background p-2.5 space-y-2">
                            <div class="flex items-center justify-between gap-2">
                              <span class="truncate font-mono text-xs font-medium text-foreground">
                                ⎇ {wt().branch ?? wt().head?.slice(0, 8) ?? "detached"}
                              </span>
                              <div class="flex items-center gap-1 shrink-0">
                                <Show when={wt().main}>
                                  <Badge variant="success">main</Badge>
                                </Show>
                                <Show when={wt().locked}>
                                  <Badge variant="warning">locked</Badge>
                                </Show>
                              </div>
                            </div>
                            <div class="flex gap-2">
                              <UiButton
                                size="sm"
                                class="flex-1"
                                onClick={() => props.onNewSessionForCwd(wt().path)}
                              >
                                + ACP Session
                              </UiButton>
                              <UiButton
                                variant="secondary"
                                size="sm"
                                class="flex-1"
                                onClick={() => setDiffCwd(wt().path)}
                              >
                                Diff
                              </UiButton>
                            </div>
                          </div>
                        )}
                      </For>
                    </div>
                  </div>
                )}
              </For>
            </Show>
          </div>
        </Match>

        {/* TICKETS */}
        <Match when={props.section === "tickets"}>
          <SubHeader
            title="Tickets"
            right={
              <UiButton
                variant="secondary"
                size="sm"
                disabled={checkingTickets()}
                onClick={handleCheckTickets}
              >
                {checkingTickets() ? "Checking…" : "↻ Check"}
              </UiButton>
            }
          />
          <div class="flex-1 min-h-0 overflow-y-auto scroll-touch px-3.5 py-3 space-y-2.5">
            <Show
              when={props.tickets.filter((t) => !t.dismissed).length > 0}
              fallback={
                <div class="py-14 text-center text-xs text-muted-foreground">
                  No active Jira tickets tracked.
                </div>
              }
            >
              <For each={props.tickets.filter((t) => !t.dismissed)} keyed={(t) => t.key}>
                {(ticket) => (
                  <div class="rounded-xl border border-border bg-card p-3.5 space-y-2">
                    <div class="flex items-start justify-between gap-2">
                      <div class="min-w-0">
                        <div class="font-mono text-xs font-bold text-sky-400">{ticket().key}</div>
                        <div class="mt-0.5 text-sm font-medium text-foreground">
                          {ticket().summary || ticket().key}
                        </div>
                      </div>
                      <Badge variant={sessionStatusVariant(ticket().last_status)}>
                        {ticket().last_status}
                      </Badge>
                    </div>
                    <Show when={ticket().last_reason}>
                      {(r) => <div class="text-xs text-muted-foreground">{r()}</div>}
                    </Show>
                    <div class="flex gap-2 pt-1">
                      <UiButton
                        size="sm"
                        class="flex-1"
                        onClick={() => props.onOpenSession(ticket().session_id)}
                      >
                        Open Session
                      </UiButton>
                      <UiButton
                        variant="outline"
                        size="sm"
                        onClick={() => handleDismissTicket(ticket().key)}
                      >
                        Dismiss
                      </UiButton>
                    </div>
                  </div>
                )}
              </For>
            </Show>
          </div>
        </Match>

        {/* ROUTINES */}
        <Match when={props.section === "routines"}>
          <SubHeader
            title="Routines"
            right={
              <UiButton variant="secondary" size="sm" onClick={() => props.onRefreshRoutines()}>
                ↻
              </UiButton>
            }
          />
          <div class="flex-1 min-h-0 overflow-y-auto scroll-touch px-3.5 py-3 space-y-2.5">
            <Show
              when={props.routines.length > 0}
              fallback={
                <div class="py-14 text-center text-xs text-muted-foreground">
                  No routines configured.
                </div>
              }
            >
              <For each={props.routines} keyed={(r) => r.id}>
                {(routine) => (
                  <div class="rounded-xl border border-border bg-card p-3.5 space-y-2">
                    <div class="flex items-start justify-between gap-2">
                      <div class="min-w-0">
                        <div class="text-sm font-semibold text-foreground">{routine().name}</div>
                        <Show when={routine().description}>
                          <div class="mt-0.5 text-xs text-muted-foreground">
                            {routine().description}
                          </div>
                        </Show>
                      </div>
                      <Badge variant={routine().valid ? sessionStatusVariant(routine().status) : "destructive"}>
                        {routine().valid ? routine().status : "invalid"}
                      </Badge>
                    </div>
                    <div class="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                      <Show when={routine().schedule}>
                        {(sc) => <span class="font-mono">{sc()}</span>}
                      </Show>
                      <span>Last: {formatRelativeTime(routine().last_run_at)}</span>
                    </div>
                    <Show when={routine().error}>
                      {(e) => <div class="text-xs text-red-400">{e()}</div>}
                    </Show>
                    <div class="flex gap-2 pt-1">
                      <UiButton
                        size="sm"
                        class="flex-1"
                        disabled={!routine().valid || runningRoutineId() === routine().id}
                        onClick={() => handleRunRoutine(routine().id)}
                      >
                        {runningRoutineId() === routine().id ? "Starting…" : "▶ Run Now"}
                      </UiButton>
                      <Show when={routine().session_id}>
                        {(sid) => (
                          <UiButton
                            variant="secondary"
                            size="sm"
                            onClick={() => props.onOpenSession(sid())}
                          >
                            Chat →
                          </UiButton>
                        )}
                      </Show>
                    </div>
                  </div>
                )}
              </For>
            </Show>
          </div>
        </Match>

        {/* AGENTS & MUX */}
        <Match when={props.section === "agents"}>
          <SubHeader
            title="Agents & Mux"
            right={
              <UiButton
                variant="secondary"
                size="sm"
                disabled={loadingAgents()}
                onClick={loadAgentsAndMux}
              >
                ↻
              </UiButton>
            }
          />
          <div class="flex-1 min-h-0 overflow-y-auto scroll-touch px-3.5 py-3 space-y-4">
            <section class="space-y-2">
              <h2 class="px-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Agent Diagnostics
              </h2>
              <For each={diagnostics()} keyed={(d) => d.agent}>
                {(diag) => (
                  <div class="rounded-xl border border-border bg-card p-3.5 space-y-2">
                    <div class="flex items-center justify-between gap-2">
                      <div class="font-semibold text-sm text-foreground">
                        {diag().display_name}
                      </div>
                      <div class="flex items-center gap-1.5">
                        <Badge variant={diag().cli_found ? "success" : "destructive"}>
                          CLI {diag().cli_found ? "ok" : "missing"}
                        </Badge>
                        <Badge variant={diag().acp_ready ? "success" : "warning"}>
                          ACP {diag().acp_ready ? "ready" : "off"}
                        </Badge>
                      </div>
                    </div>
                    <div class="font-mono text-[11px] text-muted-foreground break-all">
                      {diag().acp_command.join(" ") || diag().cli_command}
                    </div>
                    <Show when={diag().cli_version}>
                      {(v) => <div class="text-[11px] text-muted-foreground">{v()}</div>}
                    </Show>
                    <Show when={!diag().acp_ready && diag().can_auto_install}>
                      <UiButton
                        size="sm"
                        variant="secondary"
                        disabled={installingAgent() === diag().agent}
                        onClick={async () => {
                          setInstallingAgent(diag().agent);
                          try {
                            const res = await api.installAgentAdapter(diag().agent);
                            if (!res.ok) props.onError(res.error || res.output);
                            await loadAgentsAndMux();
                          } catch (err) {
                            props.onError(err instanceof Error ? err.message : String(err));
                          } finally {
                            setInstallingAgent(null);
                          }
                        }}
                      >
                        {installingAgent() === diag().agent ? "Installing…" : "Install ACP Adapter"}
                      </UiButton>
                    </Show>
                  </div>
                )}
              </For>
            </section>

            <section class="space-y-2">
              <h2 class="px-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Terminal Multiplexers
              </h2>
              <For each={muxes()} keyed={(m) => m.name}>
                {(mux) => (
                  <div class="rounded-xl border border-border bg-card p-3.5 space-y-2.5">
                    <div class="flex items-center justify-between gap-2">
                      <div>
                        <div class="text-sm font-semibold text-foreground">{mux().name}</div>
                        <div class="text-xs text-muted-foreground">{mux().detail}</div>
                      </div>
                      <Badge variant={mux().available ? "success" : "secondary"}>
                        {mux().available ? "available" : "unavailable"}
                      </Badge>
                    </div>
                    <Show when={mux().available && mux().supports_embed_attach}>
                      <div class="space-y-1.5">
                        <Show
                          when={mux().sessions.length > 0}
                          fallback={
                            <UiButton
                              size="sm"
                              variant="secondary"
                              class="w-full"
                              onClick={() => handleAttachMux(mux().name)}
                            >
                              Attach {mux().name}
                            </UiButton>
                          }
                        >
                          <For each={mux().sessions} keyed={(s) => s.id}>
                            {(sess) => (
                              <div class="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background px-2.5 py-2">
                                <div class="min-w-0">
                                  <div class="truncate font-mono text-xs text-foreground">
                                    {sess().label}
                                  </div>
                                  <Show when={sess().detail}>
                                    {(d) => (
                                      <div class="truncate text-[10px] text-muted-foreground">
                                        {d()}
                                      </div>
                                    )}
                                  </Show>
                                </div>
                                <UiButton
                                  size="sm"
                                  onClick={() => handleAttachMux(mux().name, sess().id)}
                                >
                                  Attach
                                </UiButton>
                              </div>
                            )}
                          </For>
                        </Show>
                      </div>
                    </Show>
                  </div>
                )}
              </For>
            </section>
          </div>
        </Match>

        {/* REMOTE HOSTS */}
        <Match when={props.section === "remotes"}>
          <SubHeader
            title="Remote Hosts"
            right={
              <UiButton size="sm" onClick={() => setAddRemoteOpen(true)}>
                + Add
              </UiButton>
            }
          />
          <div class="flex-1 min-h-0 overflow-y-auto scroll-touch px-3.5 py-3 space-y-2.5">
            {/* Local Host Card */}
            <div
              class={[
                "rounded-xl border p-3.5 space-y-2",
                props.activeHostId === "local"
                  ? "border-primary bg-accent/60"
                  : "border-border bg-card",
              ].join(" ")}
            >
              <div class="flex items-center justify-between gap-2">
                <div>
                  <div class="text-sm font-semibold text-foreground">Local Daemon</div>
                  <div class="font-mono text-[11px] text-muted-foreground">
                    {window.location.origin}
                    {APP_BASE}
                  </div>
                </div>
                <Badge variant={props.activeHostId === "local" ? "success" : "secondary"}>
                  {props.activeHostId === "local" ? "active" : "local"}
                </Badge>
              </div>
              <Show when={props.activeHostId !== "local"}>
                <UiButton
                  size="sm"
                  class="w-full"
                  onClick={() => props.onSelectHost({ ...LOCAL_HOST_TARGET })}
                >
                  Switch to Local
                </UiButton>
              </Show>
            </div>

            <For each={props.remotes} keyed={(r) => r.id}>
              {(remote) => {
                const isActive = () => props.activeHostId === remote().id;
                return (
                  <div
                    class={[
                      "rounded-xl border p-3.5 space-y-2.5",
                      isActive() ? "border-primary bg-accent/60" : "border-border bg-card",
                    ].join(" ")}
                  >
                    <div class="flex items-start justify-between gap-2">
                      <div class="min-w-0">
                        <div class="text-sm font-semibold text-foreground">{remote().name}</div>
                        <div class="truncate font-mono text-[11px] text-muted-foreground">
                          {remote().transport === "ssh_tunnel"
                            ? `ssh ${remote().ssh_target ?? ""} :${remote().remote_port}`
                            : remote().effective_url ?? "http"}
                        </div>
                      </div>
                      <Badge variant={remote().connected ? "success" : "secondary"}>
                        {isActive() ? "active" : remote().connected ? "connected" : "offline"}
                      </Badge>
                    </div>
                    <Show when={remote().error}>
                      {(err) => <div class="text-xs text-red-400">{err()}</div>}
                    </Show>
                    <div class="flex flex-wrap gap-2">
                      <Show when={!isActive()}>
                        <UiButton
                          size="sm"
                          class="flex-1"
                          disabled={remoteBusyId() === remote().id}
                          onClick={() => handleConnectAndSwitch(remote())}
                        >
                          {remoteBusyId() === remote().id ? "Connecting…" : "Use Host"}
                        </UiButton>
                      </Show>
                      <Show when={remote().connected}>
                        <UiButton
                          variant="secondary"
                          size="sm"
                          disabled={remoteBusyId() === remote().id}
                          onClick={() => handleDisconnectRemote(remote().id)}
                        >
                          Disconnect
                        </UiButton>
                      </Show>
                      <UiButton
                        variant="outline"
                        size="sm"
                        disabled={remoteBusyId() === remote().id}
                        onClick={() => handleDeleteRemote(remote().id)}
                      >
                        Delete
                      </UiButton>
                    </div>
                  </div>
                );
              }}
            </For>
          </div>
        </Match>

        {/* PWA & PUSH SETTINGS */}
        <Match when={props.section === "settings"}>
          <SubHeader title="PWA & Push Settings" />
          <div class="flex-1 min-h-0 overflow-y-auto scroll-touch px-3.5 py-3 space-y-4">
            {/* iOS Install Tip when opened in normal Safari tab */}
            <Show when={ios && !standalone}>
              <div class="rounded-xl border border-sky-500/40 bg-sky-500/10 p-3.5 space-y-1.5">
                <div class="text-sm font-semibold text-sky-300">Install on iPhone Home Screen</div>
                <p class="text-xs leading-relaxed text-zinc-200">
                  iOS Safari only enables background Web Push notifications for installed Home
                  Screen web apps. Tap the <strong>Share</strong> button in Safari, then choose{" "}
                  <strong>Add to Home Screen</strong>, and reopen Sentinel from your Home Screen.
                </p>
              </div>
            </Show>

            {/* Web Push Card */}
            <div class="rounded-xl border border-border bg-card p-4 space-y-3">
              <div class="flex items-center justify-between gap-2">
                <div>
                  <div class="text-sm font-semibold text-foreground">Web Push Notifications</div>
                  <div class="text-xs text-muted-foreground">
                    Instant alerts for approvals, errors, and agent completions
                  </div>
                </div>
                <Badge variant={pushSubscribed() ? "success" : "secondary"}>
                  {pushSubscribed() ? "enabled" : "off"}
                </Badge>
              </div>

              <Show when={vapidInfo()}>
                {(info) => (
                  <div class="text-xs text-muted-foreground">
                    Daemon push: {info().enabled ? "ready" : "disabled"} ·{" "}
                    {info().subscription_count} active device
                    {info().subscription_count === 1 ? "" : "s"}
                  </div>
                )}
              </Show>

              <Show when={!pushSupported}>
                <div class="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-200">
                  Web Push requires HTTPS and Service Worker + PushManager support
                  {ios && !standalone ? " (install via Add to Home Screen first)" : ""}.
                </div>
              </Show>

              <Show when={pushNotice()}>
                {(msg) => (
                  <div class="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-2.5 text-xs text-emerald-300">
                    {msg()}
                  </div>
                )}
              </Show>

              <div class="flex flex-wrap gap-2">
                <Show
                  when={!pushSubscribed()}
                  fallback={
                    <>
                      <UiButton
                        variant="secondary"
                        size="md"
                        class="flex-1"
                        disabled={pushBusy()}
                        onClick={handleTestPush}
                      >
                        Send Test Push
                      </UiButton>
                      <UiButton
                        variant="destructive"
                        size="md"
                        disabled={pushBusy()}
                        onClick={handleDisablePush}
                      >
                        Unsubscribe
                      </UiButton>
                    </>
                  }
                >
                  <UiButton
                    size="lg"
                    class="w-full"
                    disabled={pushBusy() || !pushSupported || !vapidInfo()?.enabled}
                    onClick={handleEnablePush}
                  >
                    {pushBusy() ? "Subscribing…" : "Enable Push Notifications"}
                  </UiButton>
                </Show>
              </div>
            </div>

            {/* Bearer Token Card */}
            <div class="rounded-xl border border-border bg-card p-4 space-y-2.5">
              <div>
                <div class="text-sm font-semibold text-foreground">Daemon Auth Token</div>
                <div class="text-xs text-muted-foreground">
                  Optional Bearer token stored locally on this device. Leave blank if your daemon
                  does not require a token.
                </div>
              </div>
              <input
                type="password"
                value={tokenInput()}
                onInput={(e) => setTokenInput(e.currentTarget.value)}
                placeholder="Paste bearer token (optional)"
                autocomplete="off"
                class={`${INPUT_CLS} font-mono`}
              />
              <Show when={tokenSavedMsg()}>
                {(m) => <div class="text-xs text-emerald-400">{m()}</div>}
              </Show>
              <div class="flex gap-2">
                <UiButton size="md" class="flex-1" onClick={handleSaveToken}>
                  Save Token
                </UiButton>
                <UiButton
                  variant="outline"
                  size="md"
                  onClick={() => {
                    setTokenInput("");
                    setLocalToken(null);
                    props.onTokenSaved();
                  }}
                >
                  Clear
                </UiButton>
              </div>
            </div>

            {/* Daemon Info */}
            <div class="rounded-xl border border-border bg-card p-4 space-y-1.5 text-xs">
              <div class="font-semibold text-foreground mb-1">Daemon & PWA Info</div>
              <div class="flex justify-between gap-2">
                <span class="text-muted-foreground">Version</span>
                <span class="font-mono text-foreground">
                  {props.daemonStatus?.version ?? "—"}
                </span>
              </div>
              <div class="flex justify-between gap-2">
                <span class="text-muted-foreground">PID</span>
                <span class="font-mono text-foreground">{props.daemonStatus?.pid ?? "—"}</span>
              </div>
              <div class="flex justify-between gap-2">
                <span class="text-muted-foreground">Base Path</span>
                <span class="font-mono text-foreground">{APP_BASE}</span>
              </div>
              <div class="flex justify-between gap-2">
                <span class="text-muted-foreground">Display Mode</span>
                <span class="font-mono text-foreground">
                  {standalone ? "standalone PWA" : "browser tab"}
                </span>
              </div>
            </div>
          </div>
        </Match>
            </Switch>
          </SwipeBackView>
        </div>
      </Show>

      {/* Repo Diff Bottom Sheet */}
      <BottomSheet
        open={Boolean(diffCwd())}
        onOpenChange={(o) => !o && setDiffCwd(null)}
        title={diffCwd() ? `Diff · ${folderName(diffCwd()!)}` : "Diff"}
        description={diffCwd() ?? undefined}
        tall
      >
        <div class="-mx-4 -my-3 h-[72dvh] flex flex-col">
          <Show when={diffCwd()}>
            {(cwd) => <MobileDiffViewer cwd={cwd()} onError={props.onError} />}
          </Show>
        </div>
      </BottomSheet>

      {/* Embedded Multiplexer Terminal Sheet */}
      <BottomSheet
        open={Boolean(attachedTerm())}
        onOpenChange={(o) => !o && setAttachedTerm(null)}
        title={attachedTerm()?.title || "Terminal"}
        tall
      >
        <div class="-mx-4 -my-3 h-[74dvh] flex flex-col">
          <Show when={attachedTerm()}>
            {(term) => <MobileTerminalPane terminalId={term().id} />}
          </Show>
        </div>
      </BottomSheet>

      {/* Add Remote Host Sheet */}
      <BottomSheet
        open={addRemoteOpen()}
        onOpenChange={setAddRemoteOpen}
        title="Add Remote Host"
        description="Connect to another Sentinel daemon over HTTP or SSH tunnel."
      >
        <div class="space-y-3 pb-2">
          <div>
            <label class="mb-1 block text-xs text-muted-foreground">Name</label>
            <input
              type="text"
              value={remName()}
              onInput={(e) => setRemName(e.currentTarget.value)}
              placeholder="e.g. Mac Studio"
              class={INPUT_CLS}
            />
          </div>
          <div>
            <label class="mb-1 block text-xs text-muted-foreground">Transport</label>
            <div class="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setRemTransport("http")}
                class={[
                  "rounded-lg border py-2 text-xs font-semibold",
                  remTransport() === "http"
                    ? "border-primary bg-accent text-foreground"
                    : "border-border bg-background text-muted-foreground",
                ].join(" ")}
              >
                HTTP(S)
              </button>
              <button
                type="button"
                onClick={() => setRemTransport("ssh_tunnel")}
                class={[
                  "rounded-lg border py-2 text-xs font-semibold",
                  remTransport() === "ssh_tunnel"
                    ? "border-primary bg-accent text-foreground"
                    : "border-border bg-background text-muted-foreground",
                ].join(" ")}
              >
                SSH Tunnel
              </button>
            </div>
          </div>
          <Show
            when={remTransport() === "http"}
            fallback={
              <>
                <div>
                  <label class="mb-1 block text-xs text-muted-foreground">SSH Target</label>
                  <input
                    type="text"
                    value={remSshTarget()}
                    onInput={(e) => setRemSshTarget(e.currentTarget.value)}
                    placeholder="user@host"
                    autocapitalize="off"
                    class={`${INPUT_CLS} font-mono`}
                  />
                </div>
                <div>
                  <label class="mb-1 block text-xs text-muted-foreground">Remote Port</label>
                  <input
                    type="number"
                    value={remPort()}
                    onInput={(e) => setRemPort(e.currentTarget.value)}
                    class={`${INPUT_CLS} font-mono`}
                  />
                </div>
              </>
            }
          >
            <div>
              <label class="mb-1 block text-xs text-muted-foreground">Daemon URL</label>
              <input
                type="url"
                value={remUrl()}
                onInput={(e) => setRemUrl(e.currentTarget.value)}
                placeholder="https://my-host.ts.net:47821"
                autocapitalize="off"
                class={`${INPUT_CLS} font-mono`}
              />
            </div>
          </Show>
          <div>
            <label class="mb-1 block text-xs text-muted-foreground">Token (optional)</label>
            <input
              type="password"
              value={remToken()}
              onInput={(e) => setRemToken(e.currentTarget.value)}
              placeholder="Bearer token"
              class={`${INPUT_CLS} font-mono`}
            />
          </div>
          <UiButton
            size="lg"
            class="w-full"
            disabled={remoteBusyId() === "new"}
            onClick={handleAddRemote}
          >
            {remoteBusyId() === "new" ? "Saving…" : "Save Remote Host"}
          </UiButton>
        </div>
      </BottomSheet>
    </div>
  );
}
