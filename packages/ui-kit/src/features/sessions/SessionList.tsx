import { For, Match, Show, Switch, createMemo, createSignal } from "solid-js";
import { useNavigation, type Selection } from "../../app/navigation";
import { AgentIcon } from "../../components/AgentIcon";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { ListSkeleton } from "../../components/panes";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { PrListEntry, RoomSummary, RoutineItemRow, SessionSummary } from "../../daemon/generated/protocol";
import {
  agentShortName,
  folderName,
  formatRelativeTime,
  formatUsd,
  repoGroupFromPrId,
  sessionStatusLabel,
  sessionStatusVariant,
  statusDotClass,
} from "../../lib/format";
import { botColorStyle } from "../../lib/mentions";
import { useFeatures, useNewSession } from "../context";
import { DeleteRoomOverlay, DeleteSessionOverlay } from "./DeleteSessionOverlay";
import { groupSessions, linksBySession, type SessionListItem } from "./grouping";

const ROW_CLS = "flex items-stretch overflow-hidden rounded-xl border bg-card transition-colors";

function rowState(selected: boolean, base: string): string {
  return selected ? "border-ring bg-accent" : base;
}

function DeleteButton(props: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={() => props.onClick()}
      aria-label={props.label}
      title={props.label}
      class="flex w-10 shrink-0 cursor-pointer touch-manipulation items-center justify-center border-l border-border/60 text-muted-foreground transition-colors hover:bg-status-error/12 hover:text-status-error active:bg-status-error/20 active:text-status-error pointer-coarse:w-11"
    >
      <PhosphorIcon name="trash" class="h-4 w-4" />
    </button>
  );
}

function SessionRow(props: {
  session: SessionSummary;
  prs: PrListEntry[];
  items: RoutineItemRow[];
  approvals: number;
  selected: boolean;
  onSelect: () => void;
  onDelete: () => void;
}) {
  const pending = () => Math.max(props.session.pending_approvals, props.approvals);
  const title = () => props.session.title || folderName(props.session.cwd);
  return (
    <div
      data-session-id={props.session.id}
      data-session-status={props.session.status}
      aria-current={props.selected ? "true" : undefined}
      class={[ROW_CLS, rowState(props.selected, "border-border/80")].join(" ")}
    >
      <button
        type="button"
        onClick={() => props.onSelect()}
        class="min-w-0 flex-1 cursor-pointer touch-manipulation p-2.5 text-left transition-colors hover:bg-muted/60 active:bg-accent pointer-coarse:p-3.5"
      >
        <div class="flex items-start justify-between gap-2">
          <div class="flex min-w-0 items-center gap-2">
            <AgentIcon agent={props.session.agent} labelled class="h-4 w-4 pointer-fine:h-3.5 pointer-fine:w-3.5" />
            <span class={`h-2.5 w-2.5 shrink-0 rounded-full ${statusDotClass(props.session.status)}`} />
            <span class="truncate text-sm font-semibold text-foreground pointer-fine:text-xs">{title()}</span>
          </div>
          <span class="shrink-0 text-[11px] text-muted-foreground">{formatRelativeTime(props.session.updated_at_ms)}</span>
        </div>
        <div class="mt-2 flex flex-wrap items-center gap-1.5">
          <Badge variant={sessionStatusVariant(props.session.status)}>{sessionStatusLabel(props.session.status)}</Badge>
          <Badge variant="default" class="font-mono">
            {agentShortName(props.session.agent)}
            <Show when={props.session.runtime_kind !== "acp"}> · {props.session.runtime_kind}</Show>
          </Badge>
          <Show when={props.session.worktree_branch}>
            {(br) => (
              <Badge variant="info" class="max-w-full truncate font-mono" title={props.session.worktree_path ?? undefined}>
                <PhosphorIcon name="git-branch" class="h-3 w-3 shrink-0" /> <span class="truncate">{br()}</span>
              </Badge>
            )}
          </Show>
          <Show when={props.session.paused}>
            <Badge variant="warning">paused</Badge>
          </Show>
          <Show when={pending() > 0}>
            <Badge variant="warning">
              {pending()} approval{pending() === 1 ? "" : "s"}
            </Badge>
          </Show>
          <Show when={(props.session.queued_prompts ?? 0) > 0}>
            <Badge variant="info">{props.session.queued_prompts} queued</Badge>
          </Show>
          <For each={props.prs}>
            {(pr) => <Badge variant={pr.human_open > 0 ? "warning" : "info"}>PR {repoGroupFromPrId(pr.id).number || ""}</Badge>}
          </For>
          <For each={props.items}>
            {(item) => (
              <Badge variant={item.status.toLowerCase() === "done" ? "success" : "secondary"} class="max-w-full truncate">
                {item.item_key}
              </Badge>
            )}
          </For>
          <Show when={props.session.eval_cost_usd > 0}>
            <span class="ml-auto font-mono text-[10px] text-muted-foreground">{formatUsd(props.session.eval_cost_usd)}</span>
          </Show>
        </div>
        <Show when={props.session.last_error}>
          {(err) => <div class="mt-1.5 truncate text-xs text-status-error">{err()}</div>}
        </Show>
      </button>
      <DeleteButton label={`Delete session ${title()}`} onClick={props.onDelete} />
    </div>
  );
}

function RoomRow(props: { room: RoomSummary; selected: boolean; onSelect: () => void; onDelete: () => void }) {
  const dotClass = () =>
    props.room.pending_approvals > 0
      ? "bg-status-waiting"
      : props.room.active_handle
        ? "animate-pulse bg-status-running"
        : props.room.paused
          ? "bg-status-waiting"
          : "bg-status-idle";
  const title = () => props.room.title || folderName(props.room.cwd);
  return (
    <div data-room-id={props.room.id} class={[ROW_CLS, rowState(props.selected, "border-status-running/30")].join(" ")}>
      <button
        type="button"
        onClick={() => props.onSelect()}
        class="min-w-0 flex-1 cursor-pointer touch-manipulation p-2.5 text-left transition-colors hover:bg-muted/60 active:bg-accent pointer-coarse:p-3.5"
      >
        <div class="flex items-start justify-between gap-2">
          <div class="flex min-w-0 items-center gap-2">
            <span class={`h-2.5 w-2.5 shrink-0 rounded-full ${dotClass()}`} />
            <span class="truncate text-sm font-semibold text-foreground pointer-fine:text-xs">{title()}</span>
          </div>
          <span class="shrink-0 text-[11px] text-muted-foreground">
            {formatRelativeTime(props.room.last_message_ts_ms ?? props.room.updated_at_ms)}
          </span>
        </div>
        <Show when={props.room.last_message_preview}>
          {(preview) => (
            <div class="mt-1.5 truncate text-xs text-muted-foreground">
              <Show when={props.room.last_message_sender}>
                {(sender) => <span class="mr-1 font-mono text-foreground/85">{sender()}:</span>}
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
              <Badge variant="info" class="max-w-full truncate font-mono">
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
              {props.room.pending_approvals} approval{props.room.pending_approvals === 1 ? "" : "s"}
            </Badge>
          </Show>
          <For each={props.room.members.slice(0, 4)} keyed={(m) => m.handle}>
            {(member) => (
              <span
                class={`inline-flex max-w-full items-center gap-1 rounded-full border px-1.5 py-0.5 font-mono text-[10px] ${botColorStyle(member().color).badge}`}
              >
                <span class="shrink-0">{member().avatar}</span>
                <span class="truncate">@{member().handle}</span>
              </span>
            )}
          </For>
          <Show when={props.room.members.length > 4}>
            <span class="text-[10px] text-muted-foreground">+{props.room.members.length - 4}</span>
          </Show>
        </div>
      </button>
      <DeleteButton label={`Delete room ${title()}`} onClick={props.onDelete} />
    </div>
  );
}

/** Sessions (and rooms) grouped by folder, with search and a collapsible "Done" group. */
export function SessionList() {
  const daemon = useDaemon();
  const nav = useNavigation();
  const newSession = useNewSession();
  const { slots } = useFeatures();
  const s = daemon.state;
  const [query, setQuery] = createSignal("");
  const [doneOpen, setDoneOpen] = createSignal(false);
  const [deleteSessionId, setDeleteSessionId] = createSignal<string | null>(null);
  const [deleteRoomId, setDeleteRoomId] = createSignal<string | null>(null);

  const links = createMemo(() => linksBySession(s.prs, s.routines));
  const grouped = createMemo(() =>
    groupSessions({ sessions: s.sessions, rooms: slots.rooms ? s.rooms : [], links: links(), query: query() }),
  );
  const isEmpty = () => grouped().groups.length === 0 && grouped().done.length === 0;
  const isSelected = (sel: Selection) => {
    const cur = nav.selection();
    return cur?.kind === sel.kind && cur.id === sel.id;
  };
  const select = (sel: Selection) => nav.select(sel, { replace: nav.selection() !== null });
  const pendingDelete = createMemo(() => s.sessions.find((x) => x.id === deleteSessionId()) ?? null);
  const pendingDeleteRoom = createMemo(() => s.rooms.find((r) => r.id === deleteRoomId()) ?? null);

  const sessionRow = (session: () => SessionSummary) => (
    <SessionRow
      session={session()}
      prs={links().prs.get(session().id) ?? []}
      items={links().items.get(session().id) ?? []}
      approvals={s.approvals[session().id]?.length ?? 0}
      selected={isSelected({ kind: "session", id: session().id })}
      onSelect={() => select({ kind: "session", id: session().id })}
      onDelete={() => setDeleteSessionId(session().id)}
    />
  );

  const item = (entry: () => SessionListItem) => (
    <Switch>
      <Match when={entry().kind === "session" ? (entry() as Extract<SessionListItem, { kind: "session" }>).session : null}>
        {(session) => sessionRow(session)}
      </Match>
      <Match when={entry().kind === "room" ? (entry() as Extract<SessionListItem, { kind: "room" }>).room : null}>
        {(room) => (
          <RoomRow
            room={room()}
            selected={isSelected({ kind: "room", id: room().id })}
            onSelect={() => select({ kind: "room", id: room().id })}
            onDelete={() => setDeleteRoomId(room().id)}
          />
        )}
      </Match>
    </Switch>
  );

  return (
    <div data-session-list="" class="flex h-full min-h-0 min-w-0 flex-col bg-background">
      <header class="safe-top-header min-w-0 shrink-0 border-b border-border bg-card px-3.5 pb-3 pointer-fine:px-3 pointer-fine:pb-2.5">
        <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
          <div class="flex min-w-0 items-center gap-2">
            <h1 class="truncate text-lg font-bold tracking-tight text-foreground pointer-fine:text-sm">Sessions</h1>
            <span class="shrink-0 font-mono text-[11px] text-muted-foreground">{s.sessions.length}</span>
            <span
              data-host-pill=""
              class={[
                "inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium",
                daemon.eventStream() === "open"
                  ? "border-status-running/30 bg-status-running/10 text-status-running"
                  : "border-status-waiting/35 bg-status-waiting/10 text-status-waiting",
              ].join(" ")}
            >
              <span class={`h-1.5 w-1.5 shrink-0 rounded-full ${daemon.eventStream() === "open" ? "bg-status-running" : "bg-status-waiting"}`} />
              <span class="truncate">{daemon.activeHost().name}</span>
            </span>
          </div>
          <div class="flex min-w-0 flex-wrap items-center gap-1.5">
            <Show when={slots.rooms}>
              {(rooms) => (
                <UiButton variant="secondary" size="sm" onClick={() => rooms().openBotsManager()} title="Manage bots & personas">
                  <PhosphorIcon name="robot" class="h-3.5 w-3.5" /> {s.bots.length > 0 ? s.bots.length : "Bots"}
                </UiButton>
              )}
            </Show>
            <UiButton variant="secondary" size="sm" title="Refresh" onClick={() => void daemon.refreshAll()}>
              <PhosphorIcon name="arrows-clockwise" class="h-3.5 w-3.5" />
            </UiButton>
            <UiButton size="sm" title="New session" onClick={() => newSession.open()}>
              <PhosphorIcon name="plus" class="h-3.5 w-3.5" /> New
            </UiButton>
          </div>
        </div>
        <div class="mt-2.5 pointer-fine:mt-2">
          <input
            type="search"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
            placeholder={slots.rooms ? "Search rooms, sessions, bots, repos…" : "Filter by title, path, agent, branch…"}
            class={INPUT_CLS}
          />
        </div>
      </header>

      <div class="scroll-touch min-h-0 flex-1 space-y-4 overflow-x-hidden overflow-y-auto px-3.5 py-3 pointer-fine:px-2.5">
        <Show
          when={!isEmpty()}
          fallback={
            <Show when={s.loaded} fallback={<ListSkeleton label="Loading sessions" />}>
              <div data-sessions-empty="" class="flex flex-col items-center justify-center gap-3 py-14 text-center">
                <div class="text-sm font-semibold text-foreground">
                  {query().trim() ? "No sessions match" : "No active sessions"}
                </div>
                <div class="max-w-xs text-xs text-muted-foreground">
                  Start an ACP session for structured chat, tool calls and inline approvals, or a PTY TUI agent.
                </div>
                <UiButton size="lg" onClick={() => newSession.open()}>
                  <PhosphorIcon name="plus" class="h-4 w-4" /> New session
                </UiButton>
              </div>
            </Show>
          }
        >
          <For each={grouped().groups} keyed={(g) => g.cwd}>
            {(group) => (
              <section data-session-group={group().cwd} class="space-y-2">
                <div class="flex min-w-0 items-center justify-between gap-2 px-1" title={group().cwd}>
                  <h2 class="truncate font-mono text-xs font-semibold uppercase tracking-wider text-muted-foreground pointer-fine:text-[10px]">
                    {group().label}
                  </h2>
                  <span class="shrink-0 text-[11px] text-muted-foreground">{group().items.length}</span>
                </div>
                <div class="space-y-2 pointer-fine:space-y-1.5">
                  <For each={group().items} keyed={(i) => i.key}>
                    {(entry) => item(entry)}
                  </For>
                </div>
              </section>
            )}
          </For>

          <Show when={grouped().done.length > 0}>
            <section data-session-group="done" class="space-y-2 pt-1">
              <button
                type="button"
                aria-expanded={doneOpen() ? "true" : "false"}
                onClick={() => setDoneOpen((v) => !v)}
                class="flex w-full cursor-pointer items-center justify-between rounded-lg border border-border/70 bg-card/50 px-3 py-2 text-xs font-medium text-muted-foreground hover:text-foreground active:bg-accent"
              >
                <span class="flex items-center gap-1">
                  <PhosphorIcon name={doneOpen() ? "caret-down" : "caret-right"} class="h-3.5 w-3.5" /> Done (
                  {grouped().done.length})
                </span>
                <span>{doneOpen() ? "Hide" : "Show"}</span>
              </button>
              <Show when={doneOpen()}>
                <div class="space-y-2 opacity-80 pointer-fine:space-y-1.5">
                  <For each={grouped().done} keyed={(x) => x.id}>
                    {(session) => sessionRow(session)}
                  </For>
                </div>
              </Show>
            </section>
          </Show>
        </Show>
      </div>

      <DeleteSessionOverlay session={pendingDelete()} onClose={() => setDeleteSessionId(null)} />
      <Show when={slots.rooms}>
        <DeleteRoomOverlay room={pendingDeleteRoom()} onClose={() => setDeleteRoomId(null)} />
      </Show>
    </div>
  );
}
