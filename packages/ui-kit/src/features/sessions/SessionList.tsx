import { For, Match, Show, Switch, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { Portal, type JSX } from "@solidjs/web";
import { useNavigation, type Selection } from "../../app/navigation";
import { projectHash, routineHash } from "../../app/route-selection";
import { AgentIcon } from "../../components/AgentIcon";
import { ExternalLink } from "../../components/links";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { ListSkeleton } from "../../components/panes";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { PrListEntry, RoomSummary, RoutineItemRow, SessionSummary } from "../../daemon/generated/protocol";
import {
  abbreviateHome,
  folderName,
  formatRelativeTime,
  formatUsd,
  repoGroupFromPrId,
  sessionStatusLabel,
  statusDotClass,
} from "../../lib/format";
import { composerDraftKey, hasDraft, onDraftChange } from "../../lib/composer-drafts";
import { botColorStyle } from "../../lib/mentions";
import { useFeatures, useNewSession } from "../context";
import {
  AttachToProjectOverlay,
  CreateProjectOverlay,
  ProjectPill,
} from "../projects/ProjectDialogs";
import { DeleteRoomOverlay, DeleteSessionOverlay } from "./DeleteSessionOverlay";
import {
  groupSessions,
  linksBySession,
  routineSessionIds,
  sessionBranches,
  type SessionListItem,
} from "./grouping";

const SESSION_READ_STORAGE_KEY = "leash_session_read";

function loadReadMarks(): Record<string, number> {
  try {
    const raw = localStorage.getItem(SESSION_READ_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function saveReadMarks(marks: Record<string, number>): void {
  try {
    localStorage.setItem(SESSION_READ_STORAGE_KEY, JSON.stringify(marks));
  } catch {
    // localStorage can be unavailable in restricted contexts
  }
}

/** Opens on hover, focus or click/tap; the Portal keeps it out of the rail's scroll clipping. */
function HoverTip(props: { tip: JSX.Element; children: JSX.Element; class?: string }) {
  const [pos, setPos] = createSignal<{ left: number; top: number; above: boolean } | null>(null);
  const [pinned, setPinned] = createSignal(false);
  let anchor: HTMLSpanElement | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
  };
  const compute = () => {
    if (!anchor) return null;
    const r = anchor.getBoundingClientRect();
    const width = Math.min(280, window.innerWidth - 16);
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    const above = r.top > 150;
    return { left, top: above ? r.top - 8 : r.bottom + 8, above };
  };
  const show = () => {
    clearTimer();
    const next = compute();
    if (next) setPos(next);
  };
  const hideSoon = () => {
    if (pinned()) return;
    clearTimer();
    closeTimer = setTimeout(() => setPos(null), 160);
  };
  const hideNow = () => {
    clearTimer();
    setPinned(false);
    setPos(null);
  };
  onCleanup(clearTimer);

  createEffect(
    () => pinned(),
    (isPinned) => {
      if (!isPinned) return;
      const onDown = (e: PointerEvent) => {
        const target = e.target as Element | null;
        if (target?.closest?.("[data-hover-tip]")) return;
        if (target && anchor?.contains(target)) return;
        hideNow();
      };
      document.addEventListener("pointerdown", onDown, true);
      onCleanup(() => document.removeEventListener("pointerdown", onDown, true));
    },
  );

  return (
    <span
      ref={anchor}
      class={["relative inline-flex items-center", props.class ?? ""].join(" ")}
      onPointerEnter={show}
      onPointerLeave={hideSoon}
      onFocusIn={show}
      onFocusOut={(e) => {
        const next = e.relatedTarget as Node | null;
        if (next && (anchor?.contains(next) || (next as Element).closest?.("[data-hover-tip]"))) return;
        hideSoon();
      }}
      onClick={(e) => {
        if ((e.target as Element | null)?.closest?.("[data-hover-tip]")) return;
        e.stopPropagation();
        if (pinned()) hideNow();
        else {
          setPinned(true);
          show();
        }
      }}
    >
      {props.children}
      <Show when={pos()}>
        {(p) => (
          <Portal>
            <div
              data-hover-tip=""
              role="tooltip"
              style={{ left: `${p().left}px`, top: `${p().top}px` }}
              class={[
                "fixed z-50 min-w-[216px] max-w-[min(280px,calc(100vw-16px))] rounded-lg border border-border bg-popover p-2 text-popover-foreground shadow-lg",
                p().above ? "-translate-y-full" : "",
              ].join(" ")}
              onPointerEnter={() => {
                clearTimer();
                show();
              }}
              onPointerLeave={hideSoon}
              onFocusOut={(e) => {
                const next = e.relatedTarget as Node | null;
                if (next && (next as Element).closest?.("[data-hover-tip]")) return;
                hideSoon();
              }}
              onClick={(e) => e.stopPropagation()}
            >
              {props.tip}
            </div>
          </Portal>
        )}
      </Show>
    </span>
  );
}

function BranchTip(props: { branches: string[] }) {
  return (
    <div>
      <div class="mb-1 text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">
        Branches ({props.branches.length})
      </div>
      <div class="space-y-0.5">
        <For each={props.branches}>
          {(branch, index) => (
            <div class="flex min-w-0 items-center gap-1.5 font-mono text-[10px]">
              <Show when={index() === 0}>
                <span class="h-1 w-1 shrink-0 rounded-full bg-accent-gold" />
              </Show>
              <span class={["truncate", index() === 0 ? "text-foreground" : "text-muted-foreground"].join(" ")}>
                {branch}
              </span>
            </div>
          )}
        </For>
      </div>
    </div>
  );
}

function BranchLine(props: { branches: string[]; worktreePath?: string | null }) {
  const extra = () => Math.max(0, props.branches.length - 1);
  return (
    <div class="flex min-w-0 items-center gap-1.5">
      <PhosphorIcon name="git-branch" class="h-3 w-3 shrink-0 text-muted-foreground" />
      <span class="truncate font-mono text-[11px] text-muted-foreground" title={props.worktreePath ?? undefined}>
        {props.branches[0]}
      </span>
      <Show when={extra() > 0}>
        <HoverTip tip={<BranchTip branches={props.branches} />}>
          <button
            type="button"
            data-branch-more=""
            aria-label={`${extra()} more branch${extra() === 1 ? "" : "es"}`}
            class="shrink-0 cursor-pointer touch-manipulation rounded border border-border bg-muted px-1 font-mono text-[9.5px] font-semibold leading-[1.4] text-muted-foreground hover:border-border-strong hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            +{extra()}
          </button>
        </HoverTip>
      </Show>
    </div>
  );
}

function PrTip(props: { prs: PrListEntry[] }) {
  return (
    <div>
      <div class="mb-1 text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">
        Pull requests ({props.prs.length})
      </div>
      <div class="space-y-0.5">
        <For each={props.prs}>
          {(pr) => (
            <ExternalLink
              href={pr.url}
              title={pr.title ?? pr.id}
              class="flex min-w-0 items-center gap-1.5 rounded px-1 py-1 text-[10.5px] text-foreground hover:bg-accent hover:text-action focus-visible:outline-none focus-visible:bg-accent"
            >
              <span class="shrink-0 font-mono text-[9.5px] text-muted-foreground">
                #{repoGroupFromPrId(pr.id).number || pr.id}
              </span>
              <span class="min-w-0 flex-1 truncate">{pr.title || pr.id}</span>
              <PhosphorIcon name="arrow-square-out" class="h-3 w-3 shrink-0 text-muted-foreground" />
            </ExternalLink>
          )}
        </For>
      </div>
    </div>
  );
}

function TicketTip(props: { items: RoutineItemRow[] }) {
  return (
    <div>
      <div class="mb-1 text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">
        Tickets ({props.items.length})
      </div>
      <div class="space-y-0.5">
        <For each={props.items}>
          {(item) => {
            const content = (
              <>
                <span class="shrink-0 font-mono text-[9.5px] text-muted-foreground">{item.item_key}</span>
                <span class="min-w-0 flex-1 truncate">{item.title || item.item_key}</span>
                <PhosphorIcon name="arrow-square-out" class="h-3 w-3 shrink-0 text-muted-foreground" />
              </>
            );
            const linkClass =
              "flex min-w-0 items-center gap-1.5 rounded px-1 py-1 text-[10.5px] text-foreground hover:bg-accent hover:text-action focus-visible:outline-none focus-visible:bg-accent";
            return item.url ? (
              <ExternalLink href={item.url} title={item.title ?? item.item_key} class={linkClass}>
                {content}
              </ExternalLink>
            ) : (
              <a href={routineHash(item.routine_id)} class={linkClass} onClick={(e) => e.stopPropagation()}>
                {content}
              </a>
            );
          }}
        </For>
      </div>
    </div>
  );
}

function PrIndicator(props: { prs: PrListEntry[] }) {
  const label = () => `${props.prs.length} linked PR${props.prs.length === 1 ? "" : "s"}`;
  return (
    <HoverTip tip={<PrTip prs={props.prs} />}>
      <button
        type="button"
        data-pr-indicator=""
        aria-label={label()}
        title={label()}
        class="inline-flex cursor-pointer touch-manipulation items-center gap-1 rounded text-action/75 hover:text-action focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring pointer-coarse:py-1"
      >
        <PhosphorIcon name="git-pull-request" class="h-3.5 w-3.5" />
        <span class="font-mono text-[10px] font-semibold tabular-nums">{props.prs.length}</span>
      </button>
    </HoverTip>
  );
}

function TicketIndicator(props: { items: RoutineItemRow[] }) {
  const label = () => `${props.items.length} linked ticket${props.items.length === 1 ? "" : "s"}`;
  return (
    <HoverTip tip={<TicketTip items={props.items} />}>
      <button
        type="button"
        data-ticket-indicator=""
        aria-label={label()}
        title={label()}
        class="inline-flex cursor-pointer touch-manipulation items-center gap-1 rounded text-muted-foreground/85 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring pointer-coarse:py-1"
      >
        <PhosphorIcon name="ticket" class="h-3.5 w-3.5" />
        <span class="font-mono text-[10px] font-semibold tabular-nums">{props.items.length}</span>
      </button>
    </HoverTip>
  );
}

function QueuedIndicator(props: { count: number }) {
  const label = () => `${props.count} queued prompt${props.count === 1 ? "" : "s"}`;
  return (
    <span
      data-queued-indicator=""
      aria-label={label()}
      title={label()}
      class="inline-flex items-center gap-1 text-status-running/75"
    >
      <PhosphorIcon name="clock" class="h-3.5 w-3.5" />
      <span class="font-mono text-[10px] font-semibold tabular-nums">{props.count}</span>
    </span>
  );
}

type ContextMenuButtonProps = {
  kind: "session" | "room";
  x: number;
  y: number;
  projectId?: string | null;
  onRemove: () => void;
  onCreateProject: () => void;
  onAttachProject: () => void;
  onOpenProject: (projectId: string) => void;
};

function ContextMenuButton(props: ContextMenuButtonProps) {
  const itemCls =
    "flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs font-medium hover:bg-accent active:bg-accent focus-visible:outline-none focus-visible:bg-accent";
  return (
    <Portal>
      <div
        data-context-menu=""
        role="menu"
        aria-label={props.kind === "session" ? "Session actions" : "Room actions"}
        class="fixed z-[100] min-w-[152px] rounded-lg border border-border bg-popover p-1 shadow-lg"
        style={{
          left: `${Math.max(8, Math.min(props.x, window.innerWidth - 184))}px`,
          top: `${Math.max(8, Math.min(props.y, window.innerHeight - 132))}px`,
        }}
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <Show
          when={props.projectId}
          fallback={
            <>
              <button
                type="button"
                role="menuitem"
                data-context-create-project=""
                onClick={(e) => {
                  e.stopPropagation();
                  props.onCreateProject();
                }}
                class={`${itemCls} text-foreground`}
              >
                <PhosphorIcon name="kanban" class="h-3.5 w-3.5 text-action" /> Create Project from this
              </button>
              <button
                type="button"
                role="menuitem"
                data-context-attach-project=""
                onClick={(e) => {
                  e.stopPropagation();
                  props.onAttachProject();
                }}
                class={`${itemCls} text-foreground`}
              >
                <PhosphorIcon name="plus" class="h-3.5 w-3.5 text-action" /> Attach to Project
              </button>
            </>
          }
        >
          {(pid) => (
            <button
              type="button"
              role="menuitem"
              data-context-open-project=""
              onClick={(e) => {
                e.stopPropagation();
                props.onOpenProject(pid());
              }}
              class={`${itemCls} text-foreground`}
            >
              <PhosphorIcon name="kanban" class="h-3.5 w-3.5 text-action" /> Open Project
            </button>
          )}
        </Show>
        <div class="my-1 h-px bg-border" />
        <button
          type="button"
          role="menuitem"
          data-context-remove=""
          onClick={(e) => {
            e.stopPropagation();
            props.onRemove();
          }}
          class="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs font-medium text-status-error hover:bg-status-error/12 active:bg-status-error/20 focus-visible:outline-none focus-visible:bg-status-error/12"
        >
          <PhosphorIcon name="trash" class="h-3.5 w-3.5" /> Remove
        </button>
      </div>
    </Portal>
  );
}

/** Context menu + long-press handlers shared by session and room rows. */
function rowHandlers(select: () => void, openMenu: (x: number, y: number) => void) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let origin: { x: number; y: number } | null = null;
  let suppressClick = false;

  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    origin = null;
  };
  onCleanup(clear);

  return {
    onClick: (e: MouseEvent) => {
      if (suppressClick) {
        suppressClick = false;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      select();
    },
    onContextMenu: (e: MouseEvent) => {
      e.preventDefault();
      clear();
      openMenu(e.clientX, e.clientY);
    },
    onPointerDown: (e: PointerEvent) => {
      if (e.pointerType === "mouse") return;
      const x = e.clientX;
      const y = e.clientY;
      origin = { x, y };
      timer = setTimeout(() => {
        timer = null;
        origin = null;
        suppressClick = true;
        openMenu(x, y);
      }, 500);
    },
    onPointerMove: (e: PointerEvent) => {
      if (!origin) return;
      if (Math.abs(e.clientX - origin.x) > 8 || Math.abs(e.clientY - origin.y) > 8) clear();
    },
    onPointerUp: clear,
    onPointerCancel: clear,
  };
}

function RowDivider() {
  return (
    <div
      data-row-divider=""
      class="pointer-events-none absolute inset-x-2.5 top-0 z-[1] border-t border-border/80"
      aria-hidden="true"
    />
  );
}

function NotificationBadge(props: { count: number; label: string; selected: boolean }) {
  return (
    <span
      data-notification-counter=""
      role="status"
      aria-label={props.label}
      title={props.label}
      class={[
        "absolute -top-[5.4px] -right-[5.4px] z-20 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full border border-status-waiting/70 bg-status-waiting px-1 font-mono text-[10px] font-bold leading-none text-[#14110e] tabular-nums",
        props.selected ? "ring-2 ring-accent" : "ring-2 ring-background",
      ].join(" ")}
    >
      {props.count}
    </span>
  );
}

function DraftStatusIcon(props: { kind: "session" | "room" }) {
  const content = <PhosphorIcon name="pencil-simple" label="Draft prompt" class="h-3.5 w-3.5" />;
  return props.kind === "session" ? (
    <span
      data-session-status-slot="draft"
      title="Draft prompt"
      class="inline-flex shrink-0 items-center justify-center text-status-idle"
    >
      {content}
    </span>
  ) : (
    <span
      data-room-status-slot="draft"
      title="Draft prompt"
      class="inline-flex shrink-0 items-center justify-center text-status-idle"
    >
      {content}
    </span>
  );
}

function SessionStatusSlot(props: { session: SessionSummary; unread: boolean; draft: boolean }) {
  return (
    <Show
      when={!props.session.paused}
      fallback={
        <span data-session-status-slot="paused" class="inline-flex shrink-0 items-center justify-center text-status-idle">
          <PhosphorIcon name="pause-fill" label="paused" class="h-3.5 w-3.5" />
        </span>
      }
    >
      <Show
        when={props.session.status !== "error"}
        fallback={
          <span data-session-status-slot="error" class="inline-flex shrink-0 items-center justify-center text-status-error">
            <PhosphorIcon name="warning-circle" label="error" class="h-3.5 w-3.5" />
          </span>
        }
      >
        <Show when={props.draft} fallback={
          <span
            data-session-status-slot="dot"
            role="img"
            aria-label={props.unread && props.session.status === "idle" ? "idle · unread" : sessionStatusLabel(props.session.status)}
            title={props.unread && props.session.status === "idle" ? "idle · unread" : sessionStatusLabel(props.session.status)}
            class={`h-2.5 w-2.5 shrink-0 rounded-full ${statusDotClass(props.session.status, props.unread)}`}
          />
        }>
          <DraftStatusIcon kind="session" />
        </Show>
      </Show>
    </Show>
  );
}

function SessionRow(props: {
  session: SessionSummary;
  prs: PrListEntry[];
  items: RoutineItemRow[];
  branches: string[];
  home: string;
  projectId?: string | null;
  approvals: number;
  elicitations: number;
  unread: boolean;
  draft: boolean;
  divided: () => boolean;
  selected: boolean;
  onSelect: () => void;
  openMenu: (x: number, y: number) => void;
}) {
  const title = () => props.session.title || folderName(props.session.cwd);
  const approvals = () => Math.max(props.session.pending_approvals, props.approvals);
  const elicitations = () => Math.max(props.session.pending_elicitations ?? 0, props.elicitations);
  const notificationCount = () => approvals() + elicitations();
  const notificationLabel = () => {
    const parts: string[] = [];
    if (approvals() > 0) parts.push(`${approvals()} approval${approvals() === 1 ? "" : "s"}`);
    if (elicitations() > 0) parts.push(`${elicitations()} question${elicitations() === 1 ? "" : "s"}`);
    return parts.join(" · ");
  };
  const handlers = rowHandlers(props.onSelect, props.openMenu);

  return (
    <div
      data-session-id={props.session.id}
      data-session-status={props.session.status}
      data-session-unread={props.unread ? "true" : undefined}
      aria-current={props.selected ? "true" : undefined}
      class={[
        "relative rounded-lg transition-colors",
        props.selected ? "bg-accent" : "hover:bg-muted/60 active:bg-accent",
      ].join(" ")}
      {...handlers}
    >
      <Show when={props.divided()}>
        <RowDivider />
      </Show>
      <Show when={notificationCount() > 0}>
        <NotificationBadge count={notificationCount()} label={notificationLabel()} selected={props.selected} />
      </Show>
      <button
        type="button"
        class="block w-full min-w-0 cursor-pointer touch-manipulation rounded-lg px-2.5 pt-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:px-3.5 pointer-coarse:pt-3.5"
      >
        <div class="flex min-w-0 flex-col gap-1">
          <div class="flex min-w-0 items-center gap-2">
            <AgentIcon agent={props.session.agent} labelled class="h-4 w-4 pointer-fine:h-3.5 pointer-fine:w-3.5" />
            <SessionStatusSlot session={props.session} unread={props.unread} draft={props.draft} />
            <span class="truncate text-sm font-semibold text-foreground pointer-fine:text-xs">{title()}</span>
          </div>
          <div class="truncate font-mono text-[11px] text-muted-foreground">
            {abbreviateHome(props.session.cwd, props.home)}
          </div>
        </div>
      </button>
      <Show when={props.branches.length > 0}>
        <div class="mt-1 min-w-0 px-2.5 pointer-coarse:px-3.5">
          <BranchLine branches={props.branches} worktreePath={props.session.worktree_path} />
        </div>
      </Show>
      <Show when={props.projectId}>
        {(pid) => (
          <div class="mt-1 min-w-0 px-2.5 pointer-coarse:px-3.5">
            <ProjectPill projectId={pid()} />
          </div>
        )}
      </Show>
      <div class="mt-1 flex min-w-0 items-center justify-between gap-2 px-2.5 pb-3 pointer-coarse:px-3.5 pointer-coarse:pb-3.5">
        <div class="flex min-w-0 items-center gap-2.5 text-muted-foreground">
          <Show when={props.prs.length > 0}>
            <PrIndicator prs={props.prs} />
          </Show>
          <Show when={(props.session.queued_prompts ?? 0) > 0}>
            <QueuedIndicator count={props.session.queued_prompts} />
          </Show>
          <Show when={props.items.length > 0}>
            <TicketIndicator items={props.items} />
          </Show>
          <Show when={props.session.runtime_kind !== "acp"}>
            <span data-runtime-indicator="" class="shrink-0 font-mono text-[9px] text-muted-foreground">
              {props.session.runtime_kind}
            </span>
          </Show>
        </div>
        <div class="ml-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap text-muted-foreground tabular-nums">
          <Show when={props.session.eval_cost_usd > 0}>
            <span data-session-cost="" class="font-mono text-[10px]">
              {formatUsd(props.session.eval_cost_usd)}
            </span>
            <span aria-hidden="true" class="text-[10px]">
              ·
            </span>
          </Show>
          <span data-session-time="" class="text-[11px]">
            {formatRelativeTime(props.session.updated_at_ms)}
          </span>
        </div>
      </div>
    </div>
  );
}

function RoomChips(props: { room: RoomSummary }) {
  return (
    <>
      <Badge variant="success" class="text-[10px] px-1.5 py-0.5 rounded-md">
        Room · {props.room.members.length} bot{props.room.members.length === 1 ? "" : "s"}
      </Badge>
      <Show when={props.room.active_handle}>
        {(h) => (
          <Badge variant="info" class="max-w-full truncate font-mono text-[10px] px-1.5 py-0.5 rounded-md">
            @{h()} running
          </Badge>
        )}
      </Show>
      <Show when={props.room.handoff_paused}>
        <Badge variant="warning" class="text-[10px] px-1.5 py-0.5 rounded-md">
          handoff paused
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
    </>
  );
}

function RoomRow(props: {
  room: RoomSummary;
  home: string;
  projectId?: string | null;
  approvals: number;
  elicitations: number;
  draft: boolean;
  divided: () => boolean;
  selected: boolean;
  onSelect: () => void;
  openMenu: (x: number, y: number) => void;
}) {
  const title = () => props.room.title || folderName(props.room.cwd);
  const approvals = () => Math.max(props.room.pending_approvals, props.approvals);
  const elicitations = () => Math.max(0, props.elicitations);
  const notificationCount = () => approvals() + elicitations();
  const notificationLabel = () => {
    const parts: string[] = [];
    if (approvals() > 0) parts.push(`${approvals()} approval${approvals() === 1 ? "" : "s"}`);
    if (elicitations() > 0) parts.push(`${elicitations()} question${elicitations() === 1 ? "" : "s"}`);
    return parts.join(" · ");
  };
  const dotClass = () =>
    props.room.pending_approvals > 0
      ? "bg-status-waiting"
      : props.room.active_handle
        ? "bg-status-active"
        : "bg-status-idle";
  const statusLabel = () =>
    props.room.pending_approvals > 0
      ? "waiting approval"
      : props.room.active_handle
        ? "running"
        : "idle";
  const handlers = rowHandlers(props.onSelect, props.openMenu);

  return (
    <div
      data-room-id={props.room.id}
      aria-current={props.selected ? "true" : undefined}
      class={[
        "relative rounded-lg transition-colors",
        props.selected ? "bg-accent" : "hover:bg-muted/60 active:bg-accent",
      ].join(" ")}
      {...handlers}
    >
      <Show when={props.divided()}>
        <RowDivider />
      </Show>
      <Show when={notificationCount() > 0}>
        <NotificationBadge count={notificationCount()} label={notificationLabel()} selected={props.selected} />
      </Show>
      <button
        type="button"
        class="block w-full min-w-0 cursor-pointer touch-manipulation rounded-lg px-2.5 pb-1 pt-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:px-3.5 pointer-coarse:pt-3.5"
      >
        <div class="flex min-w-0 flex-col gap-1">
          <div class="flex min-w-0 items-center gap-2">
            <Show
              when={!props.room.paused}
              fallback={
                <span data-room-status-slot="paused" class="inline-flex shrink-0 items-center justify-center text-status-idle">
                  <PhosphorIcon name="pause-fill" label="paused" class="h-3.5 w-3.5" />
                </span>
              }
            >
              <Show when={props.draft} fallback={
                <span
                  data-room-status-slot="dot"
                  role="img"
                  aria-label={statusLabel()}
                  title={statusLabel()}
                  class={`h-2.5 w-2.5 shrink-0 rounded-full ${dotClass()}`}
                />
              }>
                <DraftStatusIcon kind="room" />
              </Show>
            </Show>
            <span class="truncate text-sm font-semibold text-foreground pointer-fine:text-xs">{title()}</span>
          </div>
          <div class="truncate font-mono text-[11px] text-muted-foreground">
            {abbreviateHome(props.room.cwd, props.home)}
          </div>
          <Show when={props.room.last_message_preview}>
            {(preview) => (
              <div class="flex min-w-0 items-center gap-1 text-xs text-muted-foreground pointer-fine:text-[11px]">
                <Show when={props.room.last_message_sender}>
                  {(sender) => <span class="shrink-0 font-mono text-foreground/85">{sender()}:</span>}
                </Show>
                <span class="truncate">{preview()}</span>
              </div>
            )}
          </Show>
          <Show when={props.room.members.length > 0 || props.room.active_handle || props.room.handoff_paused}>
            <div class="flex flex-wrap items-center gap-1 pt-0.5">
              <RoomChips room={props.room} />
            </div>
          </Show>
          <Show when={props.projectId}>
            {(pid) => (
              <div class="pt-0.5">
                <ProjectPill projectId={pid()} />
              </div>
            )}
          </Show>
        </div>
      </button>
      <div class="flex min-w-0 items-center justify-end gap-2 px-2.5 pb-3 pointer-coarse:px-3.5 pointer-coarse:pb-3.5">
        <span data-room-time="" class="shrink-0 text-[11px] text-muted-foreground tabular-nums">
          {formatRelativeTime(props.room.last_message_ts_ms ?? props.room.updated_at_ms)}
        </span>
      </div>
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
  const [menu, setMenu] = createSignal<{ kind: "session" | "room"; id: string; x: number; y: number } | null>(null);
  const [createProjectTarget, setCreateProjectTarget] = createSignal<{ kind: "session" | "room"; id: string } | null>(null);
  const [attachProjectTarget, setAttachProjectTarget] = createSignal<{ kind: "session" | "room"; id: string } | null>(null);
  const [readMarks, setReadMarks] = createSignal<Record<string, number>>(loadReadMarks());
  const [draftVersion, setDraftVersion] = createSignal(0);
  onCleanup(onDraftChange(() => setDraftVersion((v) => v + 1)));
  const rowHasDraft = (kind: "session" | "room", id: string) => {
    draftVersion();
    return hasDraft(composerDraftKey(daemon.activeHost(), kind, id));
  };

  const readKey = (sessionId: string) => `${daemon.activeHost().id}:${sessionId}`;
  const links = createMemo(() => linksBySession(s.prs, s.routines));
  const routineIds = createMemo(() => routineSessionIds(s.routines));
  const visibleSessionCount = createMemo(() => s.sessions.filter((x) => !routineIds().has(x.id)).length);
  const grouped = createMemo(() =>
    groupSessions({
      sessions: s.sessions,
      rooms: slots.rooms ? s.rooms : [],
      links: links(),
      routines: s.routines,
      query: query(),
    }),
  );
  const isEmpty = () => grouped().groups.length === 0 && grouped().done.length === 0;
  const isSelected = (sel: Selection) => {
    const cur = nav.selection();
    return cur?.kind === sel.kind && cur.id === sel.id;
  };
  const select = (sel: Selection) => nav.select(sel, { replace: nav.selection() !== null });
  const pendingDelete = createMemo(() => s.sessions.find((x) => x.id === deleteSessionId()) ?? null);
  const pendingDeleteRoom = createMemo(() => s.rooms.find((r) => r.id === deleteRoomId()) ?? null);
  const home = () => s.status?.home ?? "";

  // Seed newly seen sessions as read so they start gray; later activity while unselected turns green.
  createEffect(
    () => ({ host: daemon.activeHost().id, sessions: s.sessions, marks: readMarks() }),
    ({ host, sessions, marks }) => {
      let next: Record<string, number> | null = null;
      for (const sess of sessions) {
        const key = `${host}:${sess.id}`;
        if (!(key in marks)) {
          if (!next) next = { ...marks };
          next[key] = sess.updated_at_ms;
        }
      }
      if (next) {
        setReadMarks(next);
        saveReadMarks(next);
      }
    },
  );

  // A session open in the Sessions view is read up to its latest update.
  createEffect(
    () => ({
      sel: nav.selection(),
      view: nav.view(),
      sessions: s.sessions,
      marks: readMarks(),
      host: daemon.activeHost().id,
    }),
    ({ sel, view, sessions, marks, host }) => {
      if (sel?.kind !== "session" || (view !== null && view !== "sessions")) return;
      const sess = sessions.find((x) => x.id === sel.id);
      if (!sess) return;
      const key = `${host}:${sess.id}`;
      if (marks[key] === sess.updated_at_ms) return;
      const next = { ...marks, [key]: sess.updated_at_ms };
      setReadMarks(next);
      saveReadMarks(next);
    },
  );

  const isUnread = (session: SessionSummary) => {
    if (session.status !== "idle") return false;
    const mark = readMarks()[readKey(session.id)];
    return mark !== undefined && session.updated_at_ms > mark;
  };

  createEffect(
    () => menu(),
    (open) => {
      if (!open) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") setMenu(null);
      };
      const onDown = (e: PointerEvent) => {
        const target = e.target as Element | null;
        if (target?.closest?.("[data-context-menu]")) return;
        setMenu(null);
      };
      const onScroll = () => setMenu(null);
      window.addEventListener("keydown", onKey);
      document.addEventListener("pointerdown", onDown, true);
      window.addEventListener("scroll", onScroll, true);
      onCleanup(() => {
        window.removeEventListener("keydown", onKey);
        document.removeEventListener("pointerdown", onDown, true);
        window.removeEventListener("scroll", onScroll, true);
      });
    },
  );

  const openMenu = (kind: "session" | "room", id: string, x: number, y: number) => setMenu({ kind, id, x, y });
  const removeMenuTarget = () => {
    const target = menu();
    setMenu(null);
    if (!target) return;
    if (target.kind === "session") setDeleteSessionId(target.id);
    else setDeleteRoomId(target.id);
  };
  const createProjectFromMenu = () => {
    const target = menu();
    setMenu(null);
    if (target) setCreateProjectTarget({ kind: target.kind, id: target.id });
  };
  const attachMenuTargetToProject = () => {
    const target = menu();
    setMenu(null);
    if (target) setAttachProjectTarget({ kind: target.kind, id: target.id });
  };
  const openProjectFromMenu = (projectId: string) => {
    setMenu(null);
    nav.open(projectHash(projectId));
  };

  const sessionRow = (session: () => SessionSummary, divided: () => boolean) => {
    const linkedPrs = () => links().prs.get(session().id) ?? [];
    return (
      <SessionRow
        session={session()}
        prs={linkedPrs()}
        items={links().items.get(session().id) ?? []}
        branches={sessionBranches(session(), linkedPrs(), s.repoView)}
        home={home()}
        projectId={session().project_id ?? null}
        approvals={s.approvals[session().id]?.length ?? 0}
        elicitations={s.elicitations[session().id]?.length ?? 0}
        unread={isUnread(session())}
        draft={rowHasDraft("session", session().id)}
        divided={divided}
        selected={isSelected({ kind: "session", id: session().id })}
        onSelect={() => select({ kind: "session", id: session().id })}
        openMenu={(x, y) => openMenu("session", session().id, x, y)}
      />
    );
  };

  const item = (entry: () => SessionListItem, divided: () => boolean) => (
    <Switch>
      <Match when={entry().kind === "session" ? (entry() as Extract<SessionListItem, { kind: "session" }>).session : null}>
        {(session) => sessionRow(session, divided)}
      </Match>
      <Match when={entry().kind === "room" ? (entry() as Extract<SessionListItem, { kind: "room" }>).room : null}>
        {(room) => (
          <RoomRow
            room={room()}
            home={home()}
            projectId={room().project_id ?? null}
            approvals={s.roomDetails[room().id]?.approvals?.length ?? 0}
            elicitations={s.roomDetails[room().id]?.elicitations?.length ?? 0}
            draft={rowHasDraft("room", room().id)}
            divided={divided}
            selected={isSelected({ kind: "room", id: room().id })}
            onSelect={() => select({ kind: "room", id: room().id })}
            openMenu={(x, y) => openMenu("room", room().id, x, y)}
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
            <span data-session-count="" class="shrink-0 font-mono text-[11px] text-muted-foreground">
              {visibleSessionCount()}
            </span>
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
              <section data-session-group={group().cwd} class="space-y-1">
                <div class="flex min-w-0 items-center justify-between gap-2 px-2.5" title={group().cwd}>
                  <h2 class="truncate font-sans text-xs font-semibold uppercase tracking-wider text-muted-foreground pointer-fine:text-[11px]">
                    {group().label}
                  </h2>
                  <span class="shrink-0 text-[11px] text-muted-foreground">{group().items.length}</span>
                </div>
                <For each={group().items} keyed={(i) => i.key}>
                  {(entry, index) => item(entry, () => index() > 0)}
                </For>
              </section>
            )}
          </For>

          <Show when={grouped().done.length > 0}>
            <section data-session-group="done" class="space-y-1 pt-1">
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
                <div class="opacity-80">
                  <For each={grouped().done} keyed={(x) => x.id}>
                    {(session, index) => sessionRow(session, () => index() > 0)}
                  </For>
                </div>
              </Show>
            </section>
          </Show>
        </Show>
      </div>

      <Show when={menu()}>
        {(m) => {
          const projectId = () =>
            m().kind === "session"
              ? (s.sessions.find((x) => x.id === m().id)?.project_id ?? null)
              : (s.rooms.find((r) => r.id === m().id)?.project_id ?? null);
          return (
            <ContextMenuButton
              kind={m().kind}
              x={m().x}
              y={m().y}
              projectId={projectId()}
              onRemove={removeMenuTarget}
              onCreateProject={createProjectFromMenu}
              onAttachProject={attachMenuTargetToProject}
              onOpenProject={openProjectFromMenu}
            />
          );
        }}
      </Show>
      <DeleteSessionOverlay session={pendingDelete()} onClose={() => setDeleteSessionId(null)} />
      <Show when={slots.rooms}>
        <DeleteRoomOverlay room={pendingDeleteRoom()} onClose={() => setDeleteRoomId(null)} />
      </Show>
      <CreateProjectOverlay
        open={createProjectTarget() !== null}
        onOpenChange={(open) => {
          if (!open) setCreateProjectTarget(null);
        }}
        fromSessionId={createProjectTarget()?.kind === "session" ? createProjectTarget()!.id : null}
        fromRoomId={createProjectTarget()?.kind === "room" ? createProjectTarget()!.id : null}
        onCreated={(detail) => {
          setCreateProjectTarget(null);
          void daemon.refreshSessions();
          void daemon.refreshRooms();
          void daemon.refreshProjects();
          nav.open(projectHash(detail.project.id));
        }}
      />
      <AttachToProjectOverlay
        open={attachProjectTarget() !== null}
        onOpenChange={(open) => {
          if (!open) setAttachProjectTarget(null);
        }}
        sessionId={attachProjectTarget()?.kind === "session" ? attachProjectTarget()!.id : null}
        roomId={attachProjectTarget()?.kind === "room" ? attachProjectTarget()!.id : null}
        onAttached={() => {
          setAttachProjectTarget(null);
          void daemon.refreshSessions();
          void daemon.refreshRooms();
          void daemon.refreshProjects();
        }}
      />
    </div>
  );
}
