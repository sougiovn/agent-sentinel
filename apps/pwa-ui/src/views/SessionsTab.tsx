import { For, Show, createMemo, createSignal } from "solid-js";
import {
  agentShortName,
  folderName,
  formatRelativeTime,
  statusDotClass,
} from "../lib/format";
import type { SessionSummary } from "../lib/types";
import { Badge, INPUT_CLS, UiButton } from "../components/ui/primitives";

interface RepoGroup {
  folder: string;
  sessions: SessionSummary[];
}

export function SessionsTab(props: {
  sessions: SessionSummary[];
  approvalsBySession: Record<string, number>;
  activeHostName: string;
  wsConnected: boolean;
  onSelectSession: (sessionId: string) => void;
  onNewSession: () => void;
  onRefresh: () => void;
}) {
  const [query, setQuery] = createSignal("");
  const [doneExpanded, setDoneExpanded] = createSignal(false);

  const filtered = createMemo(() => {
    const q = query().trim().toLowerCase();
    const sorted = [...props.sessions].sort((a, b) => b.updated_at_ms - a.updated_at_ms);
    if (!q) return sorted;
    return sorted.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.cwd.toLowerCase().includes(q) ||
        s.agent.toLowerCase().includes(q) ||
        (s.worktree_branch ?? "").toLowerCase().includes(q),
    );
  });

  const activeGroups = createMemo<RepoGroup[]>(() => {
    const map = new Map<string, SessionSummary[]>();
    for (const s of filtered()) {
      if (s.status === "exited") continue;
      const key = folderName(s.cwd);
      const list = map.get(key) ?? [];
      list.push(s);
      map.set(key, list);
    }
    return Array.from(map.entries()).map(([folder, sessions]) => ({
      folder,
      sessions,
    }));
  });

  const doneSessions = createMemo(() => filtered().filter((s) => s.status === "exited"));

  function renderSessionCard(s: SessionSummary) {
    const pendingCount = () =>
      Math.max(s.pending_approvals, props.approvalsBySession[s.id] ?? 0);

    return (
      <button
        type="button"
        onClick={() => props.onSelectSession(s.id)}
        class="w-full rounded-xl border border-border/80 bg-card p-3.5 text-left transition-colors active:bg-accent"
      >
        <div class="flex items-start justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <span class={`h-2.5 w-2.5 shrink-0 rounded-full ${statusDotClass(s.status)}`} />
            <span class="truncate text-sm font-semibold text-foreground">
              {s.title || folderName(s.cwd)}
            </span>
          </div>
          <span class="text-[11px] text-muted-foreground shrink-0">
            {formatRelativeTime(s.updated_at_ms)}
          </span>
        </div>

        <div class="mt-2 flex flex-wrap items-center gap-1.5">
          <Badge variant="default" class="font-mono">
            {agentShortName(s.agent)}
          </Badge>
          <Show when={s.worktree_branch}>
            {(br) => (
              <Badge variant="info" class="max-w-[180px] truncate font-mono">
                ⎇ {br()}
              </Badge>
            )}
          </Show>
          <Show when={s.paused}>
            <Badge variant="warning">paused</Badge>
          </Show>
          <Show when={pendingCount() > 0}>
            <Badge variant="warning">
              {pendingCount()} approval{pendingCount() === 1 ? "" : "s"}
            </Badge>
          </Show>
          <Show when={(s.queued_prompts ?? 0) > 0}>
            <Badge variant="info">
              {s.queued_prompts} queued
            </Badge>
          </Show>
          <Show when={s.status === "error"}>
            <Badge variant="destructive">error</Badge>
          </Show>
        </div>

        <Show when={s.last_error}>
          {(err) => (
            <div class="mt-1.5 truncate text-xs text-red-400">{err()}</div>
          )}
        </Show>
      </button>
    );
  }

  return (
    <div class="flex h-full min-h-0 flex-col">
      {/* Header */}
      <header class="safe-top-header border-b border-border bg-card px-3.5 pb-3 shrink-0">
        <div class="flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <h1 class="text-lg font-bold tracking-tight text-foreground">Sessions</h1>
              <span
                class={[
                  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium",
                  props.wsConnected
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-400"
                    : "border-amber-500/30 bg-amber-500/10 text-amber-400",
                ].join(" ")}
              >
                <span
                  class={`h-1.5 w-1.5 rounded-full ${props.wsConnected ? "bg-emerald-400" : "bg-amber-400"}`}
                />
                {props.activeHostName}
              </span>
            </div>
          </div>

          <div class="flex items-center gap-1.5 shrink-0">
            <UiButton variant="secondary" size="sm" onClick={() => props.onRefresh()}>
              ↻
            </UiButton>
            <UiButton size="sm" onClick={() => props.onNewSession()}>
              + New
            </UiButton>
          </div>
        </div>

        <div class="mt-2.5">
          <input
            type="search"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
            placeholder="Search sessions, repos, branches…"
            class={INPUT_CLS}
          />
        </div>
      </header>

      {/* Session List */}
      <div class="flex-1 min-h-0 overflow-y-auto scroll-touch px-3.5 py-3 space-y-4">
        <Show
          when={activeGroups().length > 0 || doneSessions().length > 0}
          fallback={
            <div class="flex flex-col items-center justify-center gap-3 py-14 text-center">
              <div class="text-sm font-semibold text-foreground">No active sessions</div>
              <div class="max-w-xs text-xs text-muted-foreground">
                Launch Antigravity (agy), OpenCode, Codex, or Claude Code to start chatting from
                your phone.
              </div>
              <UiButton size="lg" onClick={() => props.onNewSession()}>
                + New Agent Session
              </UiButton>
            </div>
          }
        >
          <For each={activeGroups()} keyed={(g) => g.folder}>
            {(group) => (
              <section class="space-y-2">
                <div class="flex items-center justify-between px-1">
                  <h2 class="font-mono text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {group().folder}
                  </h2>
                  <span class="text-[11px] text-muted-foreground">
                    {group().sessions.length}
                  </span>
                </div>
                <div class="space-y-2">
                  <For each={group().sessions} keyed={(s) => s.id}>
                    {(sess) => renderSessionCard(sess())}
                  </For>
                </div>
              </section>
            )}
          </For>

          <Show when={doneSessions().length > 0}>
            <section class="space-y-2 pt-1">
              <button
                type="button"
                onClick={() => setDoneExpanded((v) => !v)}
                class="flex w-full items-center justify-between rounded-lg border border-border/70 bg-card/50 px-3 py-2 text-xs font-medium text-muted-foreground active:bg-accent"
              >
                <span>
                  {doneExpanded() ? "▾" : "▸"} Done ({doneSessions().length})
                </span>
                <span>{doneExpanded() ? "Hide" : "Show"}</span>
              </button>
              <Show when={doneExpanded()}>
                <div class="space-y-2 opacity-80">
                  <For each={doneSessions()} keyed={(s) => s.id}>
                    {(sess) => renderSessionCard(sess())}
                  </For>
                </div>
              </Show>
            </section>
          </Show>
        </Show>
      </div>
    </div>
  );
}
