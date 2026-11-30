import { For, Show, createMemo, createSignal } from "solid-js";
import {
  agentShortName,
  folderName,
  formatRelativeTime,
  sessionStatusLabel,
  sessionStatusVariant,
  statusDotClass,
} from "../lib/format";
import type { RoomSummary, SessionSummary } from "../lib/types";
import { botColorStyle } from "../lib/mentions";
import { Badge, BottomSheet, INPUT_CLS, UiButton } from "../components/ui/primitives";

type UnifiedListItem =
  | { kind: "room"; id: string; cwd: string; updatedAt: number; room: RoomSummary }
  | { kind: "session"; id: string; cwd: string; updatedAt: number; session: SessionSummary };

interface RepoGroup {
  folder: string;
  items: UnifiedListItem[];
}

function TrashIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      class="h-4 w-4"
      aria-hidden="true"
    >
      <polyline points="3 6 5 6 21 6" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
      <path d="M10 11v6" />
      <path d="M14 11v6" />
      <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
    </svg>
  );
}

function SessionCard(props: {
  session: SessionSummary;
  approvalsCount: number;
  onSelect: (sessionId: string) => void;
  onDelete: (session: SessionSummary) => void;
}) {
  const pendingCount = () => Math.max(props.session.pending_approvals, props.approvalsCount);

  return (
    <div
      data-session-id={props.session.id}
      data-session-status={props.session.status}
      class="flex items-stretch overflow-hidden rounded-xl border border-border/80 bg-card transition-colors"
    >
      <button
        type="button"
        onClick={() => props.onSelect(props.session.id)}
        class="min-w-0 flex-1 p-3.5 text-left transition-colors active:bg-accent"
      >
        <div class="flex items-start justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <span
              class={`h-2.5 w-2.5 shrink-0 rounded-full ${statusDotClass(props.session.status)}`}
            />
            <span class="truncate text-sm font-semibold text-foreground">
              {props.session.title || folderName(props.session.cwd)}
            </span>
          </div>
          <span class="text-[11px] text-muted-foreground shrink-0">
            {formatRelativeTime(props.session.updated_at_ms)}
          </span>
        </div>

        <div class="mt-2 flex flex-wrap items-center gap-1.5">
          <Badge variant={sessionStatusVariant(props.session.status)}>
            {sessionStatusLabel(props.session.status)}
          </Badge>
          <Badge variant="default" class="font-mono">
            {agentShortName(props.session.agent)}
          </Badge>
          <Show when={props.session.worktree_branch}>
            {(br) => (
              <Badge variant="info" class="max-w-[180px] truncate font-mono">
                ⎇ {br()}
              </Badge>
            )}
          </Show>
          <Show when={props.session.paused}>
            <Badge variant="warning">paused</Badge>
          </Show>
          <Show when={pendingCount() > 0}>
            <Badge variant="warning">
              {pendingCount()} approval{pendingCount() === 1 ? "" : "s"}
            </Badge>
          </Show>
          <Show when={(props.session.queued_prompts ?? 0) > 0}>
            <Badge variant="info">{props.session.queued_prompts} queued</Badge>
          </Show>
        </div>

        <Show when={props.session.last_error}>
          {(err) => <div class="mt-1.5 truncate text-xs text-red-400">{err()}</div>}
        </Show>
      </button>

      <button
        type="button"
        onClick={() => props.onDelete(props.session)}
        aria-label={`Delete session ${props.session.title || folderName(props.session.cwd)}`}
        title="Delete session"
        class="flex w-11 shrink-0 items-center justify-center border-l border-border/60 text-muted-foreground transition-colors hover:bg-red-950/40 hover:text-red-400 active:bg-red-950/70 active:text-red-300 cursor-pointer touch-manipulation"
      >
        <TrashIcon />
      </button>
    </div>
  );
}

function RoomCard(props: {
  room: RoomSummary;
  onSelect: (roomId: string) => void;
  onDelete: (room: RoomSummary) => void;
}) {
  const isRunning = () => Boolean(props.room.active_handle);
  const dotClass = () =>
    props.room.pending_approvals > 0
      ? "bg-amber-400"
      : isRunning()
        ? "bg-sky-400 animate-pulse"
        : props.room.paused
          ? "bg-amber-400"
          : "bg-emerald-400";

  return (
    <div
      data-room-id={props.room.id}
      class="flex items-stretch overflow-hidden rounded-xl border border-emerald-500/25 bg-card transition-colors"
    >
      <button
        type="button"
        onClick={() => props.onSelect(props.room.id)}
        class="min-w-0 flex-1 p-3.5 text-left transition-colors active:bg-accent cursor-pointer touch-manipulation"
      >
        <div class="flex items-start justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <span class={`h-2.5 w-2.5 shrink-0 rounded-full ${dotClass()}`} />
            <span class="truncate text-sm font-semibold text-foreground">
              {props.room.title || folderName(props.room.cwd)}
            </span>
          </div>
          <span class="text-[11px] text-muted-foreground shrink-0">
            {formatRelativeTime(props.room.last_message_ts_ms ?? props.room.updated_at_ms)}
          </span>
        </div>

        <Show when={props.room.last_message_preview}>
          {(preview) => (
            <div class="mt-1.5 truncate text-xs text-muted-foreground">
              <Show when={props.room.last_message_sender}>
                {(sender) => (
                  <span class="font-mono text-zinc-300 mr-1">{sender()}:</span>
                )}
              </Show>
              {preview()}
            </div>
          )}
        </Show>

        <div class="mt-2 flex flex-wrap items-center gap-1.5">
          <Badge variant="success">
            Room · {props.room.members.length} bot{props.room.members.length === 1 ? "" : "s"}
          </Badge>
          <Show when={props.room.active_handle}>
            {(h) => (
              <Badge variant="info" class="font-mono">
                @{h()} running
              </Badge>
            )}
          </Show>
          <Show when={props.room.handoff_paused}>
            <Badge variant="warning">handoff paused</Badge>
          </Show>
          <Show when={props.room.paused}>
            <Badge variant="warning">paused</Badge>
          </Show>
          <Show when={props.room.pending_approvals > 0}>
            <Badge variant="warning">
              {props.room.pending_approvals} approval
              {props.room.pending_approvals === 1 ? "" : "s"}
            </Badge>
          </Show>
          <For each={props.room.members.slice(0, 4)} keyed={(m) => m.handle}>
            {(member) => (
              <span
                class={`inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 font-mono text-[10px] ${botColorStyle(member().color).badge}`}
              >
                <span>{member().avatar}</span>
                <span>@{member().handle}</span>
              </span>
            )}
          </For>
          <Show when={props.room.members.length > 4}>
            <span class="text-[10px] text-muted-foreground">
              +{props.room.members.length - 4}
            </span>
          </Show>
        </div>
      </button>

      <button
        type="button"
        onClick={() => props.onDelete(props.room)}
        aria-label={`Delete room ${props.room.title || folderName(props.room.cwd)}`}
        title="Delete room"
        class="flex w-11 shrink-0 items-center justify-center border-l border-border/60 text-muted-foreground transition-colors hover:bg-red-950/40 hover:text-red-400 active:bg-red-950/70 active:text-red-300 cursor-pointer touch-manipulation"
      >
        <TrashIcon />
      </button>
    </div>
  );
}

export function SessionsTab(props: {
  sessions: SessionSummary[];
  rooms: RoomSummary[];
  botsCount: number;
  approvalsBySession: Record<string, number>;
  activeHostName: string;
  wsConnected: boolean;
  onSelectSession: (sessionId: string) => void;
  onSelectRoom: (roomId: string) => void;
  onDeleteSession: (sessionId: string, opts?: { cleanupWorktree?: boolean }) => Promise<void>;
  onDeleteRoom: (roomId: string) => Promise<void>;
  onNewSession: () => void;
  onOpenBots: () => void;
  onRefresh: () => void;
}) {
  const [query, setQuery] = createSignal("");
  const [doneExpanded, setDoneExpanded] = createSignal(false);
  const [pendingDeleteId, setPendingDeleteId] = createSignal<string | null>(null);
  const [pendingDeleteRoomId, setPendingDeleteRoomId] = createSignal<string | null>(null);
  const [removeWorktree, setRemoveWorktree] = createSignal(false);
  const [deleting, setDeleting] = createSignal(false);

  const pendingDelete = createMemo(
    () => props.sessions.find((s) => s.id === pendingDeleteId()) ?? null,
  );
  const pendingDeleteRoom = createMemo(
    () => props.rooms.find((r) => r.id === pendingDeleteRoomId()) ?? null,
  );

  const filteredSessions = createMemo(() => {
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

  const filteredRooms = createMemo(() => {
    const q = query().trim().toLowerCase();
    const sorted = [...props.rooms].sort(
      (a, b) => (b.last_message_ts_ms ?? b.updated_at_ms) - (a.last_message_ts_ms ?? a.updated_at_ms),
    );
    if (!q) return sorted;
    return sorted.filter(
      (r) =>
        r.title.toLowerCase().includes(q) ||
        r.cwd.toLowerCase().includes(q) ||
        r.members.some(
          (m) => m.handle.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
        ),
    );
  });

  const activeGroups = createMemo<RepoGroup[]>(() => {
    const combined: UnifiedListItem[] = [
      ...filteredRooms().map((room) => ({
        kind: "room" as const,
        id: `room:${room.id}`,
        cwd: room.cwd,
        updatedAt: room.last_message_ts_ms ?? room.updated_at_ms,
        room,
      })),
      ...filteredSessions()
        .filter((s) => s.status !== "exited")
        .map((session) => ({
          kind: "session" as const,
          id: `session:${session.id}`,
          cwd: session.cwd,
          updatedAt: session.updated_at_ms,
          session,
        })),
    ].sort((a, b) => b.updatedAt - a.updatedAt);

    const map = new Map<string, UnifiedListItem[]>();
    for (const item of combined) {
      const key = folderName(item.cwd);
      const list = map.get(key) ?? [];
      list.push(item);
      map.set(key, list);
    }
    return Array.from(map.entries()).map(([folder, items]) => ({
      folder,
      items,
    }));
  });

  const doneSessions = createMemo(() => filteredSessions().filter((s) => s.status === "exited"));

  function openDeleteConfirm(s: SessionSummary) {
    setRemoveWorktree(false);
    setPendingDeleteId(s.id);
  }

  function openDeleteRoomConfirm(r: RoomSummary) {
    setPendingDeleteRoomId(r.id);
  }

  async function confirmDelete() {
    const target = pendingDelete();
    if (!target || deleting()) return;
    setDeleting(true);
    try {
      await props.onDeleteSession(target.id, {
        cleanupWorktree: Boolean(target.worktree_path && removeWorktree()),
      });
      setPendingDeleteId(null);
    } catch {
      // Error banner is handled by parent
    } finally {
      setDeleting(false);
    }
  }

  async function confirmDeleteRoom() {
    const target = pendingDeleteRoom();
    if (!target || deleting()) return;
    setDeleting(true);
    try {
      await props.onDeleteRoom(target.id);
      setPendingDeleteRoomId(null);
    } catch {
      // Error banner is handled by parent
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div class="flex h-full min-h-0 flex-col">
      {/* Header */}
      <header class="safe-top-header border-b border-border bg-card px-3.5 pb-3 shrink-0">
        <div class="flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <h1 class="text-lg font-bold tracking-tight text-foreground">Chats</h1>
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
            <UiButton
              variant="secondary"
              size="sm"
              onClick={() => props.onOpenBots()}
              title="Manage Bots & Personas"
            >
              🤖 {props.botsCount > 0 ? props.botsCount : "Bots"}
            </UiButton>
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
            placeholder="Search rooms, sessions, bots, repos…"
            class={INPUT_CLS}
          />
        </div>
      </header>

      {/* Unified Rooms & Sessions List */}
      <div class="flex-1 min-h-0 overflow-y-auto scroll-touch px-3.5 py-3 space-y-4">
        <Show
          when={activeGroups().length > 0 || doneSessions().length > 0}
          fallback={
            <div class="flex flex-col items-center justify-center gap-3 py-14 text-center">
              <div class="text-sm font-semibold text-foreground">No active chats or rooms</div>
              <div class="max-w-xs text-xs text-muted-foreground">
                Start a 1:1 ACP session or create a Multi-Bot Room with custom personas.
              </div>
              <div class="flex items-center gap-2">
                <UiButton variant="secondary" size="lg" onClick={() => props.onOpenBots()}>
                  🤖 Manage Bots
                </UiButton>
                <UiButton size="lg" onClick={() => props.onNewSession()}>
                  + New Chat / Room
                </UiButton>
              </div>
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
                    {group().items.length}
                  </span>
                </div>
                <div class="space-y-2">
                  <For each={group().items} keyed={(item) => item.id}>
                    {(entry) => (
                      <Show
                        when={entry().kind === "room"}
                        fallback={
                          <SessionCard
                            session={(entry() as Extract<UnifiedListItem, { kind: "session" }>).session}
                            approvalsCount={
                              props.approvalsBySession[
                                (entry() as Extract<UnifiedListItem, { kind: "session" }>).session.id
                              ] ?? 0
                            }
                            onSelect={props.onSelectSession}
                            onDelete={openDeleteConfirm}
                          />
                        }
                      >
                        <RoomCard
                          room={(entry() as Extract<UnifiedListItem, { kind: "room" }>).room}
                          onSelect={props.onSelectRoom}
                          onDelete={openDeleteRoomConfirm}
                        />
                      </Show>
                    )}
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
                    {(sess) => (
                      <SessionCard
                        session={sess()}
                        approvalsCount={props.approvalsBySession[sess().id] ?? 0}
                        onSelect={props.onSelectSession}
                        onDelete={openDeleteConfirm}
                      />
                    )}
                  </For>
                </div>
              </Show>
            </section>
          </Show>
        </Show>
      </div>

      {/* Delete Session Confirmation Sheet */}
      <BottomSheet
        open={pendingDelete() !== null}
        onOpenChange={(open) => {
          if (!open && !deleting()) setPendingDeleteId(null);
        }}
        title="Delete Session"
        description={
          pendingDelete()
            ? `${agentShortName(pendingDelete()!.agent)} · ${pendingDelete()!.status}`
            : undefined
        }
      >
        <Show when={pendingDelete()}>
          {(sess) => (
            <div class="space-y-4 pb-2">
              <div class="rounded-xl border border-border bg-background p-3 space-y-1.5">
                <div class="text-sm font-semibold text-foreground break-words">
                  {sess().title || folderName(sess().cwd)}
                </div>
                <div class="font-mono text-[11px] text-muted-foreground break-all">
                  {sess().cwd}
                </div>
                <Show when={sess().last_error}>
                  {(err) => (
                    <div class="pt-1 text-xs text-red-400 break-words">
                      Error: {err()}
                    </div>
                  )}
                </Show>
              </div>

              <p class="text-xs leading-relaxed text-muted-foreground">
                This stops the agent process (if running) and permanently deletes this session and
                its chat history from Sentinel.
              </p>

              <Show when={sess().worktree_path}>
                <label class="flex items-start gap-2.5 rounded-xl border border-border bg-background p-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={removeWorktree()}
                    onChange={(e) => setRemoveWorktree(e.currentTarget.checked)}
                    class="mt-0.5 h-4 w-4 rounded border-border accent-red-500"
                  />
                  <div class="min-w-0 text-xs">
                    <div class="font-medium text-foreground">Also remove isolated git worktree</div>
                    <div class="mt-0.5 font-mono text-[11px] text-muted-foreground break-all">
                      {sess().worktree_branch || sess().worktree_path}
                    </div>
                  </div>
                </label>
              </Show>

              <div class="flex gap-2">
                <UiButton
                  variant="secondary"
                  size="lg"
                  class="flex-1"
                  disabled={deleting()}
                  onClick={() => setPendingDeleteId(null)}
                >
                  Cancel
                </UiButton>
                <UiButton
                  variant="destructive"
                  size="lg"
                  class="flex-1"
                  disabled={deleting()}
                  onClick={() => void confirmDelete()}
                >
                  {deleting() ? "Deleting…" : "Delete Session"}
                </UiButton>
              </div>
            </div>
          )}
        </Show>
      </BottomSheet>

      {/* Delete Room Confirmation Sheet */}
      <BottomSheet
        open={pendingDeleteRoom() !== null}
        onOpenChange={(open) => {
          if (!open && !deleting()) setPendingDeleteRoomId(null);
        }}
        title="Delete Room"
        description={
          pendingDeleteRoom()
            ? `${pendingDeleteRoom()!.members.length} bot(s)`
            : undefined
        }
      >
        <Show when={pendingDeleteRoom()}>
          {(rm) => (
            <div class="space-y-4 pb-2">
              <div class="rounded-xl border border-border bg-background p-3 space-y-1">
                <div class="text-sm font-semibold text-foreground break-words">
                  {rm().title || folderName(rm().cwd)}
                </div>
                <div class="font-mono text-[11px] text-muted-foreground break-all">
                  {rm().cwd}
                </div>
              </div>
              <p class="text-xs leading-relaxed text-muted-foreground">
                This stops all active bots in this room and permanently deletes the room and its
                shared message log. Reusable bot personas are kept.
              </p>
              <div class="flex gap-2">
                <UiButton
                  variant="secondary"
                  size="lg"
                  class="flex-1"
                  disabled={deleting()}
                  onClick={() => setPendingDeleteRoomId(null)}
                >
                  Cancel
                </UiButton>
                <UiButton
                  variant="destructive"
                  size="lg"
                  class="flex-1"
                  disabled={deleting()}
                  onClick={() => void confirmDeleteRoom()}
                >
                  {deleting() ? "Deleting…" : "Delete Room"}
                </UiButton>
              </div>
            </div>
          )}
        </Show>
      </BottomSheet>
    </div>
  );
}
