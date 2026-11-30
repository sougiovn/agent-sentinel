import { For, Match, Show, Switch, createMemo, createSignal } from "solid-js";
import { api } from "../lib/api";
import {
  folderName,
  formatRelativeTime,
  formatUsd,
  permissionModeLabel,
  repoGroupFromPrId,
  sessionStatusVariant,
} from "@sentinel/ui-kit/lib";
import type {
  PendingApproval,
  PermissionMode,
  PrListEntry,
  SessionSummary,
  TerminalSummary,
  TicketRow,
  TimelineItem,
} from "@sentinel/ui-kit/daemon";
import { Badge, UiButton } from "../components/ui/primitives";
import { DiffViewer } from "../components/DiffViewer";

const PERMISSION_MODES: PermissionMode[] = ["ask", "auto_edit", "auto_all"];

interface WorkspaceGroup {
  key: string;
  label: string;
  cwd: string;
  sessions: SessionSummary[];
}

export function SessionsView(props: {
  sessions: SessionSummary[];
  terminals: TerminalSummary[];
  prs: PrListEntry[];
  tickets: TicketRow[];
  selectedSessionId: string | null;
  selectedTerminalId: string | null;
  selectedTimeline: TimelineItem[];
  selectedApprovals: PendingApproval[];
  onSelectSession: (id: string) => void;
  onSelectTerminal: (id: string) => void;
  onOpenNewSession: (cwd?: string) => void;
  onSpawnTerminal: (cwd?: string, command?: string[], title?: string) => void;
  onJumpToPr: (prId: string) => void;
  onJumpToTickets: () => void;
  onError: (msg: string) => void;
}) {
  const [promptInput, setPromptInput] = createSignal("");
  const [sendingPrompt, setSendingPrompt] = createSignal(false);
  const [updatingPermMode, setUpdatingPermMode] = createSignal(false);
  const [cleaningWorktree, setCleaningWorktree] = createSignal(false);
  const [showDoneGroup, setShowDoneGroup] = createSignal(true);
  const [searchQuery, setSearchQuery] = createSignal("");
  const [sessionTab, setSessionTab] = createSignal<"chat" | "diff">("chat");

  const selectedSession = createMemo(
    () => props.sessions.find((s) => s.id === props.selectedSessionId) ?? null,
  );

  const prsBySession = createMemo(() => {
    const map = new Map<string, PrListEntry[]>();
    for (const pr of props.prs) {
      const list = map.get(pr.session_id) ?? [];
      list.push(pr);
      map.set(pr.session_id, list);
    }
    return map;
  });

  const ticketsBySession = createMemo(() => {
    const map = new Map<string, TicketRow[]>();
    for (const t of props.tickets) {
      const list = map.get(t.session_id) ?? [];
      list.push(t);
      map.set(t.session_id, list);
    }
    return map;
  });

  const isSessionDone = (sessionId: string): boolean => {
    const linkedPrs = prsBySession().get(sessionId) ?? [];
    if (linkedPrs.length > 0) return false;
    const linkedTickets = ticketsBySession().get(sessionId) ?? [];
    if (linkedTickets.length === 0) return false;
    return linkedTickets.every((t) => t.last_status.toLowerCase() === "done");
  };

  const filteredSessions = createMemo(() => {
    const q = searchQuery().trim().toLowerCase();
    if (!q) return props.sessions;
    return props.sessions.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.cwd.toLowerCase().includes(q) ||
        s.agent.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q),
    );
  });

  const groupedSessions = createMemo(() => {
    const activeByFolder = new Map<string, SessionSummary[]>();
    const doneSessions: SessionSummary[] = [];

    for (const sess of filteredSessions()) {
      if (isSessionDone(sess.id)) {
        doneSessions.push(sess);
      } else {
        const key = sess.cwd || "unknown";
        const list = activeByFolder.get(key) ?? [];
        list.push(sess);
        activeByFolder.set(key, list);
      }
    }

    const groups: WorkspaceGroup[] = Array.from(activeByFolder.entries())
      .sort(([a], [b]) => folderName(a).localeCompare(folderName(b)))
      .map(([cwd, list]) => ({
        key: cwd,
        label: folderName(cwd),
        cwd,
        sessions: list,
      }));

    return { groups, doneSessions };
  });

  const selectedSessionPrs = createMemo(() => {
    const sid = props.selectedSessionId;
    return sid ? (prsBySession().get(sid) ?? []) : [];
  });

  const selectedSessionTickets = createMemo(() => {
    const sid = props.selectedSessionId;
    return sid ? (ticketsBySession().get(sid) ?? []) : [];
  });

  async function handleSendPrompt() {
    const sid = props.selectedSessionId;
    const text = promptInput().trim();
    if (!sid || !text) return;
    setSendingPrompt(true);
    try {
      setPromptInput("");
      await api.sendPrompt(sid, { text });
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSendingPrompt(false);
    }
  }

  async function handleTogglePause(sess: SessionSummary) {
    try {
      await api.pauseSession(sess.id, !sess.paused);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleStopSession(id: string) {
    try {
      await api.stopSession(id);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCancelTurn(id: string) {
    try {
      await api.cancelTurn(id);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSetPermissionMode(id: string, mode: PermissionMode) {
    setUpdatingPermMode(true);
    try {
      await api.setPermissionMode(id, { permission_mode: mode });
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setUpdatingPermMode(false);
    }
  }

  async function handleCleanupWorktree(id: string) {
    setCleaningWorktree(true);
    try {
      await api.cleanupWorktree(id);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setCleaningWorktree(false);
    }
  }

  function renderSessionRow(session: () => SessionSummary) {
    const linkedPrs = createMemo(() => prsBySession().get(session().id) ?? []);
    const linkedTickets = createMemo(() => ticketsBySession().get(session().id) ?? []);

    return (
      <div
        onClick={() => props.onSelectSession(session().id)}
        class={[
          "group flex cursor-pointer flex-col gap-1 rounded-md border px-2.5 py-2 text-xs transition-colors",
          props.selectedSessionId === session().id
            ? "border-ring bg-accent text-foreground"
            : "border-transparent hover:bg-muted",
        ]}
      >
        <div class="flex items-center justify-between gap-1.5">
          <span class="truncate font-medium">{session().title}</span>
          <button
            type="button"
            title="Stop session"
            class="rounded px-1 text-muted-foreground opacity-0 hover:bg-destructive/20 hover:text-red-400 group-hover:opacity-100 cursor-pointer"
            onClick={(e) => {
              e.stopPropagation();
              void handleStopSession(session().id);
            }}
          >
            ×
          </button>
        </div>

        <div class="flex flex-wrap items-center gap-1">
          <Badge variant={sessionStatusVariant(session().status)}>{session().status}</Badge>
          <Show when={session().paused}>
            <Badge variant="warning">paused</Badge>
          </Show>
          <span class="ml-auto truncate font-mono text-[10px] text-muted-foreground">
            {session().agent}
            <Show when={session().runtime_kind !== "acp"}> · {session().runtime_kind}</Show>
          </span>
        </div>

        <Show
          when={
            session().pending_approvals > 0 ||
            Boolean(session().worktree_branch) ||
            linkedPrs().length > 0 ||
            linkedTickets().length > 0 ||
            session().eval_cost_usd > 0
          }
        >
          <div class="flex flex-wrap items-center gap-1 pt-0.5">
            <Show when={session().pending_approvals > 0}>
              <Badge variant="warning">{session().pending_approvals} approval</Badge>
            </Show>
            <Show when={session().worktree_branch}>
              {(branch) => (
                <Badge variant="info" title={session().worktree_path ?? undefined}>
                  ⎇ {branch()}
                </Badge>
              )}
            </Show>
            <For each={linkedPrs()}>
              {(pr) => (
                <Badge variant={pr.human_open > 0 ? "warning" : "info"}>
                  {repoGroupFromPrId(pr.id).number || "PR"}
                </Badge>
              )}
            </For>
            <For each={linkedTickets()}>
              {(t) => (
                <Badge variant={t.last_status.toLowerCase() === "done" ? "success" : "secondary"}>
                  {t.key}
                </Badge>
              )}
            </For>
            <Show when={session().eval_cost_usd > 0}>
              <span class="ml-auto font-mono text-[10px] text-muted-foreground">
                {formatUsd(session().eval_cost_usd)}
              </span>
            </Show>
          </div>
        </Show>
      </div>
    );
  }

  return (
    <div class="flex h-full min-h-0 overflow-hidden">
      {/* Session-first Sidebar */}
      <aside class="flex w-72 shrink-0 flex-col border-r border-border bg-card/50">
        <div class="flex items-center justify-between border-b border-border px-3 py-2">
          <span class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Sessions ({props.sessions.length})
          </span>
          <UiButton size="sm" variant="default" onClick={() => props.onOpenNewSession()}>
            + New
          </UiButton>
        </div>

        <div class="border-b border-border px-2.5 py-2">
          <input
            type="text"
            value={searchQuery()}
            onInput={(e) => setSearchQuery(e.currentTarget.value)}
            placeholder="Filter sessions by title, path, agent…"
            class="w-full rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
          />
        </div>

        <div class="flex-1 space-y-3 overflow-y-auto p-2">
          <Show
            when={filteredSessions().length > 0}
            fallback={
              <div class="rounded-md border border-dashed border-border p-3 text-xs text-muted-foreground">
                No sessions match. Start an ACP or Pure TUI session to get started.
              </div>
            }
          >
            {/* Active Workspace Folder Groups */}
            <For each={groupedSessions().groups} keyed={(g) => g.key}>
              {(group) => (
                <div class="space-y-1">
                  <div
                    class="flex items-center justify-between px-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground"
                    title={group().cwd}
                  >
                    <span class="truncate">{group().label}</span>
                    <span class="font-mono text-[10px] opacity-70">{group().sessions.length}</span>
                  </div>
                  <div class="space-y-1">
                    <For each={group().sessions} keyed={(s) => s.id}>
                      {(session) => renderSessionRow(session)}
                    </For>
                  </div>
                </div>
              )}
            </For>

            {/* Done Group (linked tickets all done & no active watched PRs) */}
            <Show when={groupedSessions().doneSessions.length > 0}>
              <div class="space-y-1 border-t border-border/70 pt-2">
                <button
                  type="button"
                  onClick={() => setShowDoneGroup((v) => !v)}
                  class="flex w-full items-center justify-between px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-400/90 hover:text-emerald-300 cursor-pointer"
                >
                  <span>{showDoneGroup() ? "▾" : "▸"} Done</span>
                  <span class="font-mono text-[10px]">
                    {groupedSessions().doneSessions.length}
                  </span>
                </button>
                <Show when={showDoneGroup()}>
                  <div class="space-y-1 opacity-85">
                    <For each={groupedSessions().doneSessions} keyed={(s) => s.id}>
                      {(session) => renderSessionRow(session)}
                    </For>
                  </div>
                </Show>
              </div>
            </Show>
          </Show>
        </div>

        {/* Embedded Terminals section in sidebar */}
        <div class="border-t border-b border-border px-3 py-2 flex items-center justify-between">
          <span class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Terminals ({props.terminals.length})
          </span>
          <button
            type="button"
            onClick={() => props.onSpawnTerminal(selectedSession()?.cwd)}
            class="text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
          >
            + Shell
          </button>
        </div>
        <div class="max-h-40 space-y-1 overflow-y-auto p-2">
          <For
            each={props.terminals}
            keyed={(t) => t.id}
            fallback={
              <div class="px-1 text-xs text-muted-foreground">No embedded terminals running.</div>
            }
          >
            {(term) => (
              <div
                onClick={() => props.onSelectTerminal(term().id)}
                class={[
                  "group flex cursor-pointer items-center justify-between rounded-md px-2 py-1.5 text-xs",
                  props.selectedTerminalId === term().id
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground",
                ]}
              >
                <div class="flex min-w-0 items-center gap-1.5">
                  <span
                    class={[
                      "h-1.5 w-1.5 shrink-0 rounded-full",
                      term().running ? "bg-emerald-400" : "bg-zinc-500",
                    ]}
                  />
                  <span class="truncate font-mono">{term().title}</span>
                </div>
                <button
                  type="button"
                  title="Kill terminal"
                  class="rounded px-1 text-muted-foreground opacity-0 hover:bg-destructive/20 hover:text-red-400 group-hover:opacity-100 cursor-pointer"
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

      {/* Main Session Timeline Panel */}
      <div class="flex min-w-0 flex-1 flex-col overflow-hidden">
        <Show
          when={selectedSession()}
          fallback={
            <div class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <h2 class="text-base font-semibold">Sessions</h2>
              <p class="max-w-md text-xs text-muted-foreground">
                Start an ACP session (Antigravity, OpenCode, Codex, or Claude Code) for structured
                chat, tool calls, and inline approvals — or launch a Pure TUI agent directly inside
                libghostty-vt.
              </p>
              <div class="flex gap-2">
                <UiButton onClick={() => props.onOpenNewSession()}>+ New Agent Session</UiButton>
                <UiButton variant="secondary" onClick={() => props.onSpawnTerminal()}>
                  + New libghostty Shell
                </UiButton>
              </div>
            </div>
          }
        >
          {(sess) => (
            <>
              {/* Session Header Bar */}
              <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/40 px-4 py-2">
                <div class="flex min-w-0 flex-wrap items-center gap-2">
                  <span class="truncate text-sm font-medium">{sess().title}</span>
                  <Badge variant={sessionStatusVariant(sess().status)}>{sess().status}</Badge>
                  <Show when={sess().paused}>
                    <Badge variant="warning">paused</Badge>
                  </Show>
                  <Badge variant="secondary">{sess().agent}</Badge>
                  {/* Live Permission Policy Pill Switcher */}
                  <div
                    class="inline-flex items-center rounded-md border border-border bg-background p-0.5"
                    role="group"
                    aria-label="Permission mode"
                  >
                    <For each={PERMISSION_MODES}>
                      {(mode) => (
                        <button
                          type="button"
                          disabled={updatingPermMode() || sess().status === "exited"}
                          title={`Switch permission policy to ${permissionModeLabel(mode)}`}
                          onClick={() => {
                            if (sess().permission_mode !== mode) {
                              void handleSetPermissionMode(sess().id, mode);
                            }
                          }}
                          class={[
                            "rounded px-1.5 py-0.5 font-mono text-[10px] font-medium transition-colors cursor-pointer disabled:opacity-50",
                            sess().permission_mode === mode
                              ? mode === "auto_all"
                                ? "bg-amber-500/20 text-amber-300"
                                : mode === "auto_edit"
                                  ? "bg-sky-500/20 text-sky-300"
                                  : "bg-accent text-foreground"
                              : "text-muted-foreground hover:text-foreground",
                          ]}
                        >
                          {mode}
                        </button>
                      )}
                    </For>
                  </div>
                  <Show when={sess().worktree_branch}>
                    {(branch) => (
                      <Badge variant="info" title={sess().worktree_path ?? undefined}>
                        ⎇ {branch()}
                      </Badge>
                    )}
                  </Show>
                  <Show when={sess().model}>
                    {(m) => <Badge variant="secondary">{m()}</Badge>}
                  </Show>
                  <Show when={sess().eval_cost_usd > 0}>
                    <Badge variant="info" title={`${sess().eval_count} evaluations`}>
                      eval {formatUsd(sess().eval_cost_usd)}
                    </Badge>
                  </Show>
                  <span class="truncate font-mono text-[11px] text-muted-foreground">
                    {sess().cwd}
                  </span>
                </div>

                <div class="flex items-center gap-1.5">
                  {/* Chat / Diff Segmented Tab Switch */}
                  <div
                    class="inline-flex items-center rounded-md border border-border bg-background p-0.5"
                    role="tablist"
                    aria-label="Session pane view"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={sessionTab() === "chat" ? "true" : "false"}
                      onClick={() => setSessionTab("chat")}
                      class={[
                        "rounded px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
                        sessionTab() === "chat"
                          ? "bg-accent text-foreground"
                          : "text-muted-foreground hover:text-foreground",
                      ]}
                    >
                      Chat
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={sessionTab() === "diff" ? "true" : "false"}
                      onClick={() => setSessionTab("diff")}
                      class={[
                        "rounded px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
                        sessionTab() === "diff"
                          ? "bg-accent text-foreground"
                          : "text-muted-foreground hover:text-foreground",
                      ]}
                    >
                      Diff
                    </button>
                  </div>

                  <Show when={sess().worktree_path || sess().worktree_branch}>
                    <UiButton
                      variant="outline"
                      size="sm"
                      disabled={cleaningWorktree()}
                      title={
                        sess().worktree_path
                          ? `Remove isolated worktree at ${sess().worktree_path}`
                          : "Cleanup isolated worktree"
                      }
                      onClick={() => void handleCleanupWorktree(sess().id)}
                    >
                      {cleaningWorktree() ? "Cleaning…" : "Cleanup Worktree"}
                    </UiButton>
                  </Show>
                  <UiButton
                    variant="outline"
                    size="sm"
                    onClick={() => handleTogglePause(sess())}
                  >
                    {sess().paused ? "Resume" : "Pause"}
                  </UiButton>
                  <UiButton
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      props.onSpawnTerminal(sess().cwd, undefined, `shell · ${sess().agent}`)
                    }
                  >
                    + Shell
                  </UiButton>
                  <Show when={sess().status === "running"}>
                    <UiButton
                      variant="destructive"
                      size="sm"
                      onClick={() => handleCancelTurn(sess().id)}
                    >
                      Cancel Turn
                    </UiButton>
                  </Show>
                  <UiButton
                    variant="ghost"
                    size="sm"
                    title="Stop & remove session"
                    onClick={() => handleStopSession(sess().id)}
                  >
                    Stop
                  </UiButton>
                </div>
              </div>

              {/* Linked PRs / Tickets context bar */}
              <Show when={selectedSessionPrs().length > 0 || selectedSessionTickets().length > 0}>
                <div class="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/70 bg-muted/30 px-4 py-1.5 text-[11px]">
                  <span class="text-muted-foreground">Linked:</span>
                  <For each={selectedSessionPrs()}>
                    {(pr) => (
                      <button
                        type="button"
                        onClick={() => props.onJumpToPr(pr.id)}
                        class="inline-flex items-center gap-1 rounded border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-sky-300 hover:bg-sky-500/20 cursor-pointer"
                      >
                        <span>PR {repoGroupFromPrId(pr.id).number || pr.id}</span>
                        <Show when={pr.human_open > 0}>
                          <span class="text-amber-300">({pr.human_open} human)</span>
                        </Show>
                      </button>
                    )}
                  </For>
                  <For each={selectedSessionTickets()}>
                    {(t) => (
                      <button
                        type="button"
                        onClick={() => props.onJumpToTickets()}
                        class="inline-flex items-center gap-1 rounded border border-border bg-secondary px-2 py-0.5 text-foreground hover:bg-accent cursor-pointer"
                      >
                        <span class="font-mono">{t.key}</span>
                        <span class="text-muted-foreground">· {t.last_status}</span>
                      </button>
                    )}
                  </For>
                </div>
              </Show>

              {/* Last Error Banner */}
              <Show when={sess().last_error}>
                {(err) => (
                  <div class="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-1.5 text-xs text-red-300">
                    Last error: {err()}
                  </div>
                )}
              </Show>

              {/* Pending Approvals Banner */}
              <Show when={props.selectedApprovals.length > 0}>
                <div class="shrink-0 space-y-2 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2.5">
                  <For each={props.selectedApprovals} keyed={(a) => a.request_id}>
                    {(approval) => (
                      <div class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-card px-3 py-2">
                        <div class="min-w-0 flex-1">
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
                                variant={opt.kind.includes("allow") ? "default" : "secondary"}
                                onClick={() =>
                                  api.resolveApproval(
                                    approval().session_id,
                                    approval().request_id,
                                    { option_id: opt.option_id },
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
                                { option_id: null },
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

              {/* Main Body: Chat Timeline + Composer OR Git Diff Viewer */}
              <Show
                when={sessionTab() === "diff"}
                fallback={
                  <>
                    {/* ACP Chat Timeline */}
                    <div class="flex-1 space-y-3 overflow-y-auto px-4 py-3">
                      <For
                        each={props.selectedTimeline}
                        fallback={
                          <div class="text-xs text-muted-foreground">
                            Session ready ({sess().native_session_id ?? "initializing…"}) · updated{" "}
                            {formatRelativeTime(sess().updated_at_ms)}. Send a prompt below.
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
                                    <span class="font-mono font-medium">
                                      {tc().title}
                                      <Show when={tc().kind}>
                                        <span class="ml-1.5 text-[10px] font-normal text-muted-foreground">
                                          ({tc().kind})
                                        </span>
                                      </Show>
                                    </span>
                                    <Badge variant={sessionStatusVariant(tc().status)}>
                                      {tc().status}
                                    </Badge>
                                  </div>
                                  <Show when={tc().raw_input}>
                                    <pre class="mt-1.5 max-h-32 overflow-auto rounded bg-background/70 p-2 font-mono text-[11px] text-muted-foreground">
                                      {JSON.stringify(tc().raw_input, null, 2)}
                                    </pre>
                                  </Show>
                                  <Show when={tc().raw_output}>
                                    <details class="mt-1.5">
                                      <summary class="cursor-pointer text-[10px] text-muted-foreground">
                                        Output
                                      </summary>
                                      <pre class="mt-1 max-h-40 overflow-auto rounded bg-background/70 p-2 font-mono text-[11px] text-muted-foreground">
                                        {JSON.stringify(tc().raw_output, null, 2)}
                                      </pre>
                                    </details>
                                  </Show>
                                </div>
                              )}
                            </Match>
                            <Match when={item.type === "permission_request" ? item : null}>
                              {(perm) => (
                                <div class="max-w-3xl rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs">
                                  <div class="flex items-center justify-between gap-2">
                                    <span class="font-medium text-amber-200">{perm().title}</span>
                                    <Badge
                                      variant={
                                        perm().cancelled
                                          ? "destructive"
                                          : perm().resolved_option_id
                                            ? "success"
                                            : "warning"
                                      }
                                    >
                                      {perm().cancelled
                                        ? "denied"
                                        : perm().resolved_option_id
                                          ? `resolved: ${perm().resolved_option_id}`
                                          : "pending"}
                                    </Badge>
                                  </div>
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
                            sess().status === "starting" ||
                            sess().status === "exited"
                          }
                          onClick={handleSendPrompt}
                          class="self-end"
                        >
                          Send
                        </UiButton>
                      </div>
                      <Show when={sess().queued_prompts > 0}>
                        <div class="mt-1.5 text-[11px] text-amber-300">
                          {sess().queued_prompts} prompt{sess().queued_prompts === 1 ? "" : "s"} queued,
                          sent when the current turn ends
                        </div>
                      </Show>
                    </div>
                  </>
                }
              >
                <div class="min-h-0 flex-1 overflow-hidden">
                  <DiffViewer
                    sessionId={sess().id}
                    cwd={sess().cwd}
                    prId={selectedSessionPrs()[0]?.id ?? null}
                    onError={props.onError}
                  />
                </div>
              </Show>
            </>
          )}
        </Show>
      </div>
    </div>
  );
}
