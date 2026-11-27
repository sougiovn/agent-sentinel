import { For, Match, Show, Switch, createEffect, createMemo, createSignal, createStore, onSettled } from "solid-js";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Resizable,
  ResizableHandle,
  ResizablePanel,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
} from "@ui-sdk/solid";
import { api, wsUrl } from "./lib/api";
import type {
  AgentKind,
  DaemonEvent,
  DaemonStatus,
  PendingApproval,
  SessionStatus,
  SessionSummary,
  TerminalSummary,
  TimelineItem,
} from "./lib/types";
import { Badge, type BadgeVariant, UiButton } from "./components/ui/primitives";
import { TerminalPane } from "./components/TerminalPane";

function statusVariant(status: SessionStatus): BadgeVariant {
  switch (status) {
    case "running":
      return "info";
    case "waiting_approval":
      return "warning";
    case "idle":
      return "success";
    case "error":
      return "destructive";
    case "starting":
      return "secondary";
    case "exited":
      return "secondary";
  }
}

export function App() {
  const [daemonStatus, setDaemonStatus] = createSignal<DaemonStatus | null>(null);
  const [wsConnected, setWsConnected] = createSignal(false);
  const [globalError, setGlobalError] = createSignal<string | null>(null);

  const [store, setStore] = createStore<{
    sessions: SessionSummary[];
    terminals: TerminalSummary[];
    timelines: Record<string, TimelineItem[]>;
    approvals: Record<string, PendingApproval[]>;
  }>({
    sessions: [],
    terminals: [],
    timelines: {},
    approvals: {},
  });

  const [selectedSessionId, setSelectedSessionId] = createSignal<string | null>(null);
  const [selectedTerminalId, setSelectedTerminalId] = createSignal<string | null>(null);
  const [showTerminalDrawer, setShowTerminalDrawer] = createSignal(true);

  const [promptInput, setPromptInput] = createSignal("");
  const [sendingPrompt, setSendingPrompt] = createSignal(false);

  // New session dialog state
  const [newSessionOpen, setNewSessionOpen] = createSignal(false);
  const [newAgent, setNewAgent] = createSignal<AgentKind>("agy");
  const [newCwd, setNewCwd] = createSignal("/home/user/repos/agent-sentinel");
  const [newTitle, setNewTitle] = createSignal("");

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

  async function refreshAll() {
    try {
      const [status, sessions, terminals] = await Promise.all([
        api.status(),
        api.listSessions(),
        api.listTerminals(),
      ]);
      setDaemonStatus(status);
      setStore((s) => {
        s.sessions = sessions;
        s.terminals = terminals;
      });
      if (!selectedSessionId() && sessions.length > 0) {
        setSelectedSessionId(sessions[0]!.id);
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

  // Connect global daemon event WebSocket with auto-reconnect
  onSettled(() => {
    let closed = false;
    let ws: WebSocket | null = null;
    let retryTimer: number | null = null;

    const connect = () => {
      if (closed) return;
      ws = new WebSocket(wsUrl("/ws"));
      ws.onopen = () => {
        if (closed) return;
        setWsConnected(true);
        void refreshAll();
      };
      ws.onmessage = (ev) => {
        if (closed || typeof ev.data !== "string") return;
        const event = JSON.parse(ev.data) as DaemonEvent;
        applyDaemonEvent(event);
      };
      ws.onclose = () => {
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
      if (ws) ws.close();
    };
  });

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
              (ev.kind === "agent_message" && x.type === "agent_message" && x.id === ev.message_id) ||
              (ev.kind === "agent_thought" && x.type === "agent_thought" && x.id === ev.message_id),
          );
          if (existing && (existing.type === "agent_message" || existing.type === "agent_thought")) {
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
          list.push(ev.approval);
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
      case "hello":
        break;
    }
  }

  async function handleCreateSession() {
    try {
      const created = await api.createSession({
        agent: newAgent(),
        cwd: newCwd().trim(),
        title: newTitle().trim() || undefined,
      });
      setNewSessionOpen(false);
      setNewTitle("");
      setSelectedSessionId(created.id);
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSpawnTerminal(command?: string[], title?: string) {
    try {
      const cwd = selectedSession()?.cwd ?? newCwd();
      const term = await api.createTerminal({
        cwd,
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

  async function handleSendPrompt() {
    const sid = selectedSessionId();
    const text = promptInput().trim();
    if (!sid || !text) return;
    setSendingPrompt(true);
    try {
      setPromptInput("");
      await api.sendPrompt(sid, text);
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : String(err));
    } finally {
      setSendingPrompt(false);
    }
  }

  return (
    <div class="flex h-screen w-screen flex-col overflow-hidden bg-background text-foreground">
      {/* Top Header */}
      <header class="flex h-11 shrink-0 items-center justify-between border-b border-border bg-card px-3">
        <div class="flex items-center gap-2.5">
          <div class="flex h-6 w-6 items-center justify-center rounded-md bg-primary text-xs font-bold text-primary-foreground">
            S
          </div>
          <span class="text-sm font-semibold tracking-tight">Agent Sentinel v2</span>
          <Badge variant="secondary">Phase 0 Spike</Badge>
          <Badge variant={wsConnected() ? "success" : "destructive"}>
            <span
              class={[
                "h-1.5 w-1.5 rounded-full",
                wsConnected() ? "bg-emerald-400" : "bg-red-400",
              ].join(" ")}
            />
            {wsConnected() ? `daemon pid ${daemonStatus()?.pid ?? "..."}` : "disconnected"}
          </Badge>
        </div>

        <div class="flex items-center gap-2">
          <UiButton variant="outline" size="sm" onClick={() => setShowTerminalDrawer((v) => !v)}>
            {showTerminalDrawer() ? "Hide Terminal" : "Show Terminal"}
          </UiButton>
          <UiButton variant="secondary" size="sm" onClick={() => handleSpawnTerminal()}>
            + Shell (libghostty)
          </UiButton>
          <UiButton variant="default" size="sm" onClick={() => setNewSessionOpen(true)}>
            + New ACP Session
          </UiButton>
        </div>
      </header>

      <Show when={globalError()}>
        {(err) => (
          <div class="flex items-center justify-between border-b border-red-500/30 bg-red-500/10 px-3 py-1.5 text-xs text-red-300">
            <span>{err()}</span>
            <button
              class="text-red-200 underline hover:text-white"
              onClick={() => setGlobalError(null)}
            >
              dismiss
            </button>
          </div>
        )}
      </Show>

      {/* Main Layout */}
      <div class="flex min-h-0 flex-1 overflow-hidden">
        {/* Sidebar */}
        <aside class="flex w-64 shrink-0 flex-col border-r border-border bg-card/50">
          <div class="border-b border-border px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            ACP Sessions ({store.sessions.length})
          </div>
          <div class="flex-1 space-y-1 overflow-y-auto p-2">
            <For
              each={store.sessions}
              keyed={(s) => s.id}
              fallback={
                <div class="rounded-md border border-dashed border-border p-3 text-xs text-muted-foreground">
                  No active ACP sessions. Start Antigravity (agy) or OpenCode above.
                </div>
              }
            >
              {(session) => (
                <div
                  onClick={() => setSelectedSessionId(session().id)}
                  class={[
                    "group flex cursor-pointer flex-col gap-1 rounded-md border px-2.5 py-2 text-xs transition-colors",
                    selectedSessionId() === session().id
                      ? "border-ring bg-accent text-foreground"
                      : "border-transparent hover:bg-muted",
                  ].join(" ")}
                >
                  <div class="flex items-center justify-between gap-2">
                    <span class="truncate font-medium">{session().title}</span>
                    <button
                      title="Stop session"
                      class="rounded px-1 text-muted-foreground opacity-0 hover:bg-destructive/20 hover:text-red-400 group-hover:opacity-100"
                      onClick={(e) => {
                        e.stopPropagation();
                        void api.stopSession(session().id);
                      }}
                    >
                      ×
                    </button>
                  </div>
                  <div class="flex items-center justify-between gap-1.5">
                    <Badge variant={statusVariant(session().status)}>{session().status}</Badge>
                    <span class="truncate font-mono text-[10px] text-muted-foreground">
                      {session().agent}
                    </span>
                  </div>
                  <Show when={session().pending_approvals > 0}>
                    <Badge variant="warning">
                      {session().pending_approvals} approval needed
                    </Badge>
                  </Show>
                </div>
              )}
            </For>
          </div>

          <div class="border-t border-b border-border px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Embedded Terminals ({store.terminals.length})
          </div>
          <div class="max-h-48 space-y-1 overflow-y-auto p-2">
            <For
              each={store.terminals}
              keyed={(t) => t.id}
              fallback={
                <div class="px-1 text-xs text-muted-foreground">
                  No terminals running in daemon.
                </div>
              }
            >
              {(term) => (
                <div
                  onClick={() => {
                    setSelectedTerminalId(term().id);
                    setShowTerminalDrawer(true);
                  }}
                  class={[
                    "group flex cursor-pointer items-center justify-between rounded-md px-2 py-1.5 text-xs",
                    selectedTerminalId() === term().id
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground",
                  ].join(" ")}
                >
                  <div class="flex min-w-0 items-center gap-1.5">
                    <span
                      class={[
                        "h-1.5 w-1.5 shrink-0 rounded-full",
                        term().running ? "bg-emerald-400" : "bg-zinc-500",
                      ].join(" ")}
                    />
                    <span class="truncate font-mono">{term().title}</span>
                  </div>
                  <button
                    title="Kill terminal"
                    class="rounded px-1 text-muted-foreground opacity-0 hover:bg-destructive/20 hover:text-red-400 group-hover:opacity-100"
                    onClick={(e) => {
                      e.stopPropagation();
                      void api.killTerminal(term().id);
                    }}
                  >
                    ×
                  </button>
                </div>
              )}
            </For>
          </div>
        </aside>

        {/* Center + Resizable Terminal Drawer */}
        <main class="flex min-w-0 flex-1 flex-col overflow-hidden">
          <Resizable orientation="vertical" class="flex h-full flex-col">
            {/* Top Pane: ACP Session Timeline */}
            <ResizablePanel defaultSize={showTerminalDrawer() ? 60 : 100} minSize={25}>
              <div class="flex h-full flex-col overflow-hidden">
                <Show
                  when={selectedSession()}
                  fallback={
                    <div class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                      <h2 class="text-base font-semibold">Agent Sentinel v2 — Embedded Runtime</h2>
                      <p class="max-w-md text-xs text-muted-foreground">
                        Start an ACP session (Antigravity or OpenCode) to test structured streaming,
                        tool calls, and permission approvals — or launch an embedded libghostty-vt
                        terminal that survives closing and reopening this window.
                      </p>
                      <div class="flex gap-2">
                        <UiButton onClick={() => setNewSessionOpen(true)}>
                          + New ACP Session
                        </UiButton>
                        <UiButton variant="secondary" onClick={() => handleSpawnTerminal()}>
                          + New libghostty Terminal
                        </UiButton>
                      </div>
                    </div>
                  }
                >
                  {(sess) => (
                    <>
                      {/* Session Bar */}
                      <div class="flex shrink-0 items-center justify-between border-b border-border bg-card/40 px-4 py-2">
                        <div class="flex min-w-0 items-center gap-2">
                          <span class="truncate text-sm font-medium">{sess().title}</span>
                          <Badge variant={statusVariant(sess().status)}>{sess().status}</Badge>
                          <span class="truncate font-mono text-[11px] text-muted-foreground">
                            {sess().cwd}
                          </span>
                        </div>
                        <div class="flex items-center gap-2">
                          <UiButton
                            variant="outline"
                            size="sm"
                            onClick={() => handleSpawnTerminal(undefined, `shell · ${sess().agent}`)}
                          >
                            + Workspace Shell
                          </UiButton>
                          <Show when={sess().status === "running"}>
                            <UiButton
                              variant="destructive"
                              size="sm"
                              onClick={() => api.cancelTurn(sess().id)}
                            >
                              Cancel Turn
                            </UiButton>
                          </Show>
                        </div>
                      </div>

                      {/* Pending Approvals Banner */}
                      <Show when={selectedApprovals().length > 0}>
                        <div class="shrink-0 space-y-2 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2.5">
                          <For each={selectedApprovals()} keyed={(a) => a.request_id}>
                            {(approval) => (
                              <div class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-card px-3 py-2">
                                <div class="min-w-0">
                                  <div class="text-xs font-medium text-amber-300">
                                    Permission requested: {approval().title}
                                  </div>
                                  <Show when={approval().raw_input}>
                                    <pre class="mt-1 max-h-24 overflow-auto font-mono text-[11px] text-muted-foreground">
                                      {JSON.stringify(approval().raw_input, null, 2)}
                                    </pre>
                                  </Show>
                                </div>
                                <div class="flex flex-wrap items-center gap-1.5">
                                  <For each={approval().options}>
                                    {(opt) => (
                                      <UiButton
                                        size="sm"
                                        variant={
                                          opt.kind.includes("allow") ? "default" : "secondary"
                                        }
                                        onClick={() =>
                                          api.resolveApproval(
                                            approval().session_id,
                                            approval().request_id,
                                            opt.option_id,
                                          )
                                        }
                                      >
                                        {opt.name}
                                      </UiButton>
                                    )}
                                  </For>
                                  <UiButton
                                    size="sm"
                                    variant="destructive"
                                    onClick={() =>
                                      api.resolveApproval(
                                        approval().session_id,
                                        approval().request_id,
                                        null,
                                      )
                                    }
                                  >
                                    Deny
                                  </UiButton>
                                </div>
                              </div>
                            )}
                          </For>
                        </div>
                      </Show>

                      {/* Timeline */}
                      <div class="flex-1 space-y-3 overflow-y-auto px-4 py-3">
                        <For
                          each={selectedTimeline()}
                          fallback={
                            <div class="text-xs text-muted-foreground">
                              Session ready ({sess().native_session_id ?? "initializing…"}). Send a
                              prompt below.
                            </div>
                          }
                        >
                          {(item) => (
                            <Switch>
                              <Match when={item.type === "user_message" ? item : null}>
                                {(msg) => (
                                  <div class="ml-auto max-w-3xl rounded-lg border border-border bg-secondary px-3.5 py-2 text-xs whitespace-pre-wrap">
                                    <div class="mb-1 text-[10px] font-semibold uppercase text-muted-foreground">
                                      You
                                    </div>
                                    {msg().text}
                                  </div>
                                )}
                              </Match>
                              <Match when={item.type === "agent_thought" ? item : null}>
                                {(thought) => (
                                  <details class="max-w-3xl rounded-md border border-border/60 bg-muted/40 px-3 py-1.5 text-xs">
                                    <summary class="cursor-pointer text-[11px] font-medium text-muted-foreground">
                                      Thought
                                    </summary>
                                    <div class="mt-1.5 whitespace-pre-wrap font-mono text-[11px] text-muted-foreground">
                                      {thought().text}
                                    </div>
                                  </details>
                                )}
                              </Match>
                              <Match when={item.type === "agent_message" ? item : null}>
                                {(msg) => (
                                  <div class="max-w-3xl rounded-lg border border-border bg-card px-3.5 py-2.5 text-xs leading-relaxed whitespace-pre-wrap">
                                    {msg().text}
                                  </div>
                                )}
                              </Match>
                              <Match when={item.type === "tool_call" ? item : null}>
                                {(tc) => (
                                  <div class="max-w-3xl rounded-md border border-border bg-muted/60 px-3 py-2 text-xs">
                                    <div class="flex items-center justify-between gap-2">
                                      <span class="font-mono font-medium">{tc().title}</span>
                                      <Badge variant="info">{tc().status}</Badge>
                                    </div>
                                    <Show when={tc().raw_input}>
                                      <pre class="mt-1.5 max-h-32 overflow-auto rounded bg-background/70 p-2 font-mono text-[11px] text-muted-foreground">
                                        {JSON.stringify(tc().raw_input, null, 2)}
                                      </pre>
                                    </Show>
                                  </div>
                                )}
                              </Match>
                              <Match when={item.type === "turn_finished" ? item : null}>
                                {(done) => (
                                  <div class="text-[11px] text-muted-foreground">
                                    — Turn finished ({done().stop_reason}) —
                                  </div>
                                )}
                              </Match>
                              <Match when={item.type === "error" ? item : null}>
                                {(err) => (
                                  <div class="max-w-3xl rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                                    Error: {err().message}
                                  </div>
                                )}
                              </Match>
                            </Switch>
                          )}
                        </For>
                      </div>

                      {/* Composer */}
                      <div class="shrink-0 border-t border-border bg-card/60 p-3">
                        <div class="flex gap-2">
                          <textarea
                            rows={2}
                            value={promptInput()}
                            onInput={(e) => setPromptInput(e.currentTarget.value)}
                            onKeyDown={(e) => {
                              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                                e.preventDefault();
                                void handleSendPrompt();
                              }
                            }}
                            placeholder="Send a prompt to this ACP session… (Ctrl+Enter to send)"
                            class="flex-1 resize-none rounded-md border border-input bg-background px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                          />
                          <UiButton
                            disabled={
                              sendingPrompt() ||
                              !promptInput().trim() ||
                              sess().status === "starting"
                            }
                            onClick={handleSendPrompt}
                            class="self-end"
                          >
                            Send
                          </UiButton>
                        </div>
                      </div>
                    </>
                  )}
                </Show>
              </div>
            </ResizablePanel>

            {/* Bottom Pane: Embedded libghostty-vt Terminal Drawer */}
            <Show when={showTerminalDrawer()}>
              <ResizableHandle class="h-1 cursor-row-resize bg-border hover:bg-ring transition-colors" />
              <ResizablePanel defaultSize={40} minSize={15}>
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
                      <TabsList class="flex shrink-0 items-center gap-1 border-b border-border bg-card px-2 py-1">
                        <For each={store.terminals} keyed={(t) => t.id}>
                          {(term) => (
                            <TabsTab
                              value={term().id}
                              class="rounded px-2.5 py-1 font-mono text-[11px] text-muted-foreground transition-colors data-[selected]:bg-accent data-[selected]:text-foreground cursor-pointer"
                            >
                              {term().title}
                            </TabsTab>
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
                        </div>
                      </TabsList>

                      <For each={store.terminals} keyed={(t) => t.id}>
                        {(term) => (
                          <TabsPanel
                            value={term().id}
                            class="min-h-0 flex-1 data-[hidden]:hidden"
                          >
                            <Show when={selectedTerminalId() === term().id}>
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
      </div>

      {/* New ACP Session Dialog (@ui-sdk/solid Dialog styled like shadcn/ui) */}
      <Dialog open={newSessionOpen()} onOpenChange={(open) => setNewSessionOpen(open)}>
        <DialogBackdrop class="fixed inset-0 z-40 bg-black/70 backdrop-blur-xs" />
        <DialogContent class="fixed left-1/2 top-1/2 z-50 w-full max-w-md -translate-x-1/2 -translate-y-1/2 rounded-lg border border-border bg-card p-5 shadow-xl">
          <DialogTitle class="text-sm font-semibold">New ACP Agent Session</DialogTitle>
          <DialogDescription class="mt-1 text-xs text-muted-foreground">
            Spawn a managed coding agent in sentinel-daemon via Agent Client Protocol.
          </DialogDescription>

          <div class="mt-4 space-y-3 text-xs">
            <div>
              <label class="mb-1 block font-medium text-muted-foreground">Agent</label>
              <div class="grid grid-cols-2 gap-1.5">
                <For
                  each={
                    daemonStatus()?.available_agents ?? [
                      { agent: "agy" as AgentKind, command: "agy acp", available: true, acp_supported: true },
                      { agent: "opencode" as AgentKind, command: "opencode acp", available: true, acp_supported: true },
                    ]
                  }
                >
                  {(info) => (
                    <button
                      type="button"
                      disabled={!info.available}
                      onClick={() => setNewAgent(info.agent)}
                      class={[
                        "flex items-center justify-between rounded-md border px-2.5 py-2 text-left transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed",
                        newAgent() === info.agent
                          ? "border-primary bg-accent text-foreground"
                          : "border-border bg-background text-muted-foreground hover:bg-muted",
                      ].join(" ")}
                    >
                      <span class="font-medium">{info.agent}</span>
                      <span class="font-mono text-[10px]">
                        {info.available ? "ready" : "missing"}
                      </span>
                    </button>
                  )}
                </For>
              </div>
            </div>

            <div>
              <label class="mb-1 block font-medium text-muted-foreground">Working Directory</label>
              <input
                type="text"
                value={newCwd()}
                onInput={(e) => setNewCwd(e.currentTarget.value)}
                class="w-full rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs focus:outline-none focus:ring-1 focus:ring-ring"
              />
            </div>

            <div>
              <label class="mb-1 block font-medium text-muted-foreground">
                Title (optional)
              </label>
              <input
                type="text"
                value={newTitle()}
                onInput={(e) => setNewTitle(e.currentTarget.value)}
                placeholder="e.g. Review auth flow"
                class="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
              />
            </div>
          </div>

          <div class="mt-5 flex justify-end gap-2">
            <DialogClose class="inline-flex h-8 items-center rounded-md border border-border px-3 text-xs font-medium hover:bg-accent cursor-pointer">
              Cancel
            </DialogClose>
            <UiButton onClick={handleCreateSession}>Start Session</UiButton>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
