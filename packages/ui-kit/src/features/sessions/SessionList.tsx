import { For, Match, Show, Switch, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { Portal, type JSX } from "@solidjs/web";
import { selectionHostId, useNavigation, type Selection } from "../../app/navigation";
import { projectHash, routineHash } from "../../app/route-selection";
import { AgentIcon } from "../../components/AgentIcon";
import { HostSection } from "../../components/HostSection";
import { ExternalLink } from "../../components/links";
import { PhosphorIcon, type PhosphorIconName } from "../../components/PhosphorIcon";
import { ListSkeleton } from "../../components/panes";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { PrListEntry, RoomSummary, RoutineItemRow, SessionSummary } from "../../daemon/generated/protocol";
import { hostKey, normalizeHostId, type HostDescriptor } from "../../daemon/hosts";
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
import {
  clampRevealSwipeOffset,
  decideQueuedSwipeAxis,
  resolveRevealSwipeOutcome,
} from "../../lib/queued-swipe";
import type { SwipeAxisDecision } from "../../lib/swipe";
import { useBreakpoint } from "../../hooks/useBreakpoint";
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

function TicketTip(props: { items: RoutineItemRow[]; hostId: string }) {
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
              <a href={routineHash(item.routine_id, props.hostId)} class={linkClass} onClick={(e) => e.stopPropagation()}>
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

function TicketIndicator(props: { items: RoutineItemRow[]; hostId: string }) {
  const label = () => `${props.items.length} linked ticket${props.items.length === 1 ? "" : "s"}`;
  return (
    <HoverTip tip={<TicketTip items={props.items} hostId={props.hostId} />}>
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

const SWIPE_ACTION_WIDTH_PX = 72;

type SwipeAction = {
  key: "open-project" | "create-project" | "attach-project" | "remove";
  label: string;
  ariaLabel: string;
  icon: PhosphorIconName;
  danger?: boolean;
  onClick: () => void;
};

function swipeActionsForRow(params: {
  projectId?: string | null;
  onOpenProject: (projectId: string) => void;
  onCreateProject: () => void;
  onAttachProject: () => void;
  onRemove: () => void;
}): SwipeAction[] {
  const projectActions: SwipeAction[] = params.projectId
    ? [
        {
          key: "open-project",
          label: "Open",
          ariaLabel: "Open Project",
          icon: "kanban",
          onClick: () => params.onOpenProject(params.projectId!),
        },
      ]
    : [
        {
          key: "create-project",
          label: "New Project",
          ariaLabel: "Create Project from this",
          icon: "kanban",
          onClick: params.onCreateProject,
        },
        {
          key: "attach-project",
          label: "Attach",
          ariaLabel: "Attach to Project",
          icon: "plus",
          onClick: params.onAttachProject,
        },
      ];
  return [
    ...projectActions,
    {
      key: "remove",
      label: "Remove",
      ariaLabel: "Remove",
      icon: "trash",
      danger: true,
      onClick: params.onRemove,
    },
  ];
}

/** Mobile row wrapper: swipe left to reveal the row actions behind the card. */
function MobileSwipeRow(props: {
  kind: "session" | "room";
  open: boolean;
  onOpenChange: (open: boolean) => void;
  actions: SwipeAction[];
  children: JSX.Element;
}) {
  const [rowEl, setRowEl] = createSignal<HTMLDivElement | undefined>();
  const [offset, setOffset] = createSignal(0);
  const [dragging, setDragging] = createSignal(false);
  const revealWidth = () => {
    const count = Math.max(1, props.actions.length);
    return count * SWIPE_ACTION_WIDTH_PX;
  };
  const actionsVisible = () => props.open || offset() > 4;

  createEffect(
    () => props.open,
    (isOpen) => {
      if (untrack(dragging)) return;
      setOffset(isOpen ? revealWidth() : 0);
    },
  );

  createEffect(rowEl, (el) => {
    if (!el) return;
    let tracking = false;
    let axis: SwipeAxisDecision = "pending";
    let startX = 0;
    let startY = 0;
    let startOffset = 0;
    let lastX = 0;
    let lastTime = 0;
    let velocityLeft = 0;
    let suppressClick = false;
    let suppressTimer: ReturnType<typeof setTimeout> | null = null;

    const clearSuppressTimer = () => {
      if (suppressTimer !== null) {
        clearTimeout(suppressTimer);
        suppressTimer = null;
      }
    };
    const suppressNextClick = () => {
      suppressClick = true;
      clearSuppressTimer();
      suppressTimer = setTimeout(() => {
        suppressClick = false;
        suppressTimer = null;
      }, 120);
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      if (e.target instanceof Element && e.target.closest("[data-swipe-actions]")) return;
      const touch = e.touches[0]!;
      tracking = true;
      axis = "pending";
      suppressClick = false;
      clearSuppressTimer();
      startX = lastX = touch.clientX;
      startY = touch.clientY;
      startOffset = offset();
      lastTime = performance.now();
      velocityLeft = 0;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!tracking || e.touches.length !== 1) return;
      const touch = e.touches[0]!;
      const dx = touch.clientX - startX;
      if (axis === "pending") {
        const decision = decideQueuedSwipeAxis(dx, touch.clientY - startY, startOffset > 0);
        if (decision === "pending") return;
        axis = decision;
        if (axis === "vertical") {
          tracking = false;
          return;
        }
        setDragging(true);
        suppressNextClick();
      }
      if (e.cancelable) e.preventDefault();
      const now = performance.now();
      const dt = now - lastTime;
      if (dt > 0) {
        velocityLeft = velocityLeft * 0.35 + (-(touch.clientX - lastX) / dt) * 0.65;
        lastX = touch.clientX;
        lastTime = now;
      }
      setOffset(clampRevealSwipeOffset(startOffset - dx, revealWidth()));
    };

    const finish = (cancelled: boolean) => {
      if (!tracking) return;
      tracking = false;
      const wasHorizontal = axis === "horizontal";
      axis = "pending";
      setDragging(false);
      if (!wasHorizontal) return;
      suppressNextClick();
      const outcome = resolveRevealSwipeOutcome({
        offsetX: offset(),
        revealWidth: revealWidth(),
        velocityLeftPxPerMs: velocityLeft,
        wasOpen: startOffset > 0,
        cancelled,
      });
      if (outcome === "open") {
        setOffset(revealWidth());
        props.onOpenChange(true);
      } else {
        setOffset(0);
        props.onOpenChange(false);
      }
    };

    const onTouchEnd = () => finish(false);
    const onTouchCancel = () => finish(true);

    const onClickCapture = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest?.("[data-swipe-actions]")) return;
      if (suppressClick) {
        suppressClick = false;
        clearSuppressTimer();
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (props.open) {
        e.preventDefault();
        e.stopPropagation();
        props.onOpenChange(false);
      }
    };

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchCancel, { passive: true });
    el.addEventListener("click", onClickCapture, true);
    onCleanup(() => {
      clearSuppressTimer();
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchCancel);
      el.removeEventListener("click", onClickCapture, true);
    });
  });

  return (
    <div
      ref={setRowEl}
      data-swipe-row={props.kind}
      data-swipe-ignore="true"
      data-swipe-open={props.open ? "true" : "false"}
      class="relative"
    >
      <div
        data-swipe-actions=""
        aria-hidden={!props.open ? "true" : undefined}
        class={[
          "absolute inset-y-0 right-0 z-0 flex items-stretch transition-opacity duration-150",
          actionsVisible() ? "opacity-100" : "opacity-0",
          props.open ? "pointer-events-auto" : "pointer-events-none",
        ].join(" ")}
      >
        <For each={props.actions}>
          {(action) => (
            <button
              type="button"
              data-swipe-action={action.key}
              aria-label={action.ariaLabel}
              tabindex={props.open ? 0 : -1}
              onClick={() => {
                props.onOpenChange(false);
                action.onClick();
              }}
              class={[
                "flex h-full cursor-pointer touch-manipulation flex-col items-center justify-center gap-0.5 px-1 text-center text-[10px] font-medium leading-tight active:opacity-85 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                action.danger
                  ? "bg-status-error text-white active:bg-status-error/85"
                  : "border border-border bg-secondary text-foreground active:bg-accent",
              ].join(" ")}
              style={{ width: `${SWIPE_ACTION_WIDTH_PX}px` }}
            >
              <PhosphorIcon name={action.icon} class="h-4 w-4" />
              <span>{action.label}</span>
            </button>
          )}
        </For>
      </div>
      <div
        data-swipe-surface=""
        class="relative z-10 bg-background"
        style={{
          transform: offset() > 0 ? `translateX(-${offset()}px)` : "translateX(0px)",
          transition: dragging() ? "none" : "transform 240ms cubic-bezier(0.32, 0.72, 0, 1)",
        }}
      >
        {props.children}
      </div>
    </div>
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
function rowHandlers(select: () => void, openMenu: (x: number, y: number) => void, isMobile: () => boolean) {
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
      if (isMobile()) return;
      openMenu(e.clientX, e.clientY);
    },
    onPointerDown: (e: PointerEvent) => {
      if (e.pointerType === "mouse" || isMobile()) return;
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
  hostId: string;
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
  mobile: boolean;
  swipeOpen: boolean;
  onSwipeOpenChange: (open: boolean) => void;
  onRemove: () => void;
  onCreateProject: () => void;
  onAttachProject: () => void;
  onOpenProject: (projectId: string) => void;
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
  const handlers = rowHandlers(props.onSelect, props.openMenu, () => props.mobile);
  const actions = () =>
    swipeActionsForRow({
      projectId: props.projectId,
      onOpenProject: props.onOpenProject,
      onCreateProject: props.onCreateProject,
      onAttachProject: props.onAttachProject,
      onRemove: props.onRemove,
    });

  const card = () => (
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
            <ProjectPill projectId={pid()} hostId={props.hostId} />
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
            <TicketIndicator items={props.items} hostId={props.hostId} />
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

  return (
    <>
      {props.mobile ? (
        <MobileSwipeRow
          kind="session"
          open={props.swipeOpen}
          onOpenChange={props.onSwipeOpenChange}
          actions={actions()}
        >
          {card()}
        </MobileSwipeRow>
      ) : (
        card()
      )}
    </>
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
  hostId: string;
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
  mobile: boolean;
  swipeOpen: boolean;
  onSwipeOpenChange: (open: boolean) => void;
  onRemove: () => void;
  onCreateProject: () => void;
  onAttachProject: () => void;
  onOpenProject: (projectId: string) => void;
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
  const handlers = rowHandlers(props.onSelect, props.openMenu, () => props.mobile);
  const actions = () =>
    swipeActionsForRow({
      projectId: props.projectId,
      onOpenProject: props.onOpenProject,
      onCreateProject: props.onCreateProject,
      onAttachProject: props.onAttachProject,
      onRemove: props.onRemove,
    });

  const card = () => (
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
                <ProjectPill projectId={pid()} hostId={props.hostId} />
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

  return (
    <>
      {props.mobile ? (
        <MobileSwipeRow
          kind="room"
          open={props.swipeOpen}
          onOpenChange={props.onSwipeOpenChange}
          actions={actions()}
        >
          {card()}
        </MobileSwipeRow>
      ) : (
        card()
      )}
    </>
  );
}

/** Sessions (and rooms) grouped by folder, with search and a collapsible "Done" group. */
interface HostTargetRef {
  hostId: string;
  kind: "session" | "room";
  id: string;
}

export function SessionList() {
  const daemon = useDaemon();
  const nav = useNavigation();
  const newSession = useNewSession();
  const { slots } = useFeatures();
  const bp = useBreakpoint();
  const mobile = () => !bp.isWide();
  const [query, setQuery] = createSignal("");
  const [doneOpenByHost, setDoneOpenByHost] = createSignal<Record<string, boolean>>({});
  const [deleteSessionTarget, setDeleteSessionTarget] = createSignal<{ hostId: string; id: string } | null>(null);
  const [deleteRoomTarget, setDeleteRoomTarget] = createSignal<{ hostId: string; id: string } | null>(null);
  const [menu, setMenu] = createSignal<(HostTargetRef & { x: number; y: number }) | null>(null);
  const [swipeOpenKey, setSwipeOpenKey] = createSignal<string | null>(null);
  const [createProjectTarget, setCreateProjectTarget] = createSignal<HostTargetRef | null>(null);
  const [attachProjectTarget, setAttachProjectTarget] = createSignal<HostTargetRef | null>(null);
  const [readMarks, setReadMarks] = createSignal<Record<string, number>>(loadReadMarks());
  const [draftVersion, setDraftVersion] = createSignal(0);
  onCleanup(onDraftChange(() => setDraftVersion((v) => v + 1)));

  const rowHasDraft = (hostId: string, kind: "session" | "room", id: string) => {
    draftVersion();
    const target = { id: hostId, baseUrl: daemon.connection.hostTarget(hostId).baseUrl };
    return hasDraft(composerDraftKey(target, kind, id));
  };

  const readKey = (hostId: string, sessionId: string) => `${hostId}:${sessionId}`;

  const visibleSessionCount = createMemo(() => {
    let total = 0;
    for (const host of daemon.hosts()) {
      const st = daemon.hostStore(host.id)?.state;
      if (!st) continue;
      const routineIds = routineSessionIds(st.routines);
      total += st.sessions.filter((x) => !routineIds.has(x.id)).length;
    }
    return total;
  });

  const totalBotsCount = createMemo(() => {
    let total = 0;
    for (const host of daemon.hosts()) {
      total += daemon.hostStore(host.id)?.state.bots.length ?? 0;
    }
    return total;
  });

  const isSelected = (sel: Selection) => {
    const cur = nav.selection();
    return (
      cur?.kind === sel.kind &&
      cur.id === sel.id &&
      selectionHostId(cur) === selectionHostId(sel)
    );
  };
  const select = (sel: Selection) => {
    setSwipeOpenKey(null);
    nav.select(sel, { replace: nav.selection() !== null });
  };

  const pendingDelete = createMemo(() => {
    const target = deleteSessionTarget();
    if (!target) return null;
    const session = daemon.stateFor(target.hostId).sessions.find((x) => x.id === target.id);
    return session ? { hostId: target.hostId, session } : null;
  });
  const pendingDeleteRoom = createMemo(() => {
    const target = deleteRoomTarget();
    if (!target) return null;
    const room = daemon.stateFor(target.hostId).rooms.find((r) => r.id === target.id);
    return room ? { hostId: target.hostId, room } : null;
  });

  // Seed newly seen sessions across all connected hosts as read so they start gray; later activity while unselected turns green.
  createEffect(
    () => ({ sessions: daemon.allSessions(), marks: readMarks() }),
    ({ sessions, marks }) => {
      let next: Record<string, number> | null = null;
      for (const sess of sessions) {
        const key = readKey(sess.hostId, sess.id);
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
      sessions: daemon.allSessions(),
      marks: readMarks(),
    }),
    ({ sel, view, sessions, marks }) => {
      if (sel?.kind !== "session" || (view !== null && view !== "sessions")) return;
      const hostId = selectionHostId(sel);
      const sess = sessions.find((x) => x.hostId === hostId && x.id === sel.id);
      if (!sess) return;
      const key = readKey(hostId, sess.id);
      if (marks[key] === sess.updated_at_ms) return;
      const next = { ...marks, [key]: sess.updated_at_ms };
      setReadMarks(next);
      saveReadMarks(next);
    },
  );

  const isUnread = (hostId: string, session: SessionSummary) => {
    if (session.status !== "idle") return false;
    const mark = readMarks()[readKey(hostId, session.id)];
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

  const openMenu = (hostId: string, kind: "session" | "room", id: string, x: number, y: number) => {
    setSwipeOpenKey(null);
    setMenu({ hostId, kind, id, x, y });
  };
  const swipeKey = (hostId: string, kind: "session" | "room", id: string) => hostKey(hostId, `${kind}:${id}`);
  const isSwipeOpen = (hostId: string, kind: "session" | "room", id: string) =>
    swipeOpenKey() === swipeKey(hostId, kind, id);
  const setSwipeOpen = (hostId: string, kind: "session" | "room", id: string, open: boolean) =>
    setSwipeOpenKey((current) => {
      const key = swipeKey(hostId, kind, id);
      return open ? key : current === key ? null : current;
    });
  const removeTarget = (hostId: string, kind: "session" | "room", id: string) => {
    setSwipeOpenKey(null);
    if (kind === "session") setDeleteSessionTarget({ hostId, id });
    else setDeleteRoomTarget({ hostId, id });
  };
  const beginCreateProject = (hostId: string, kind: "session" | "room", id: string) => {
    setSwipeOpenKey(null);
    setCreateProjectTarget({ hostId, kind, id });
  };
  const beginAttachProject = (hostId: string, kind: "session" | "room", id: string) => {
    setSwipeOpenKey(null);
    setAttachProjectTarget({ hostId, kind, id });
  };
  const openProject = (hostId: string, projectId: string) => {
    setSwipeOpenKey(null);
    nav.open(projectHash(projectId, hostId));
  };
  const removeMenuTarget = () => {
    const target = menu();
    setMenu(null);
    if (target) removeTarget(target.hostId, target.kind, target.id);
  };
  const createProjectFromMenu = () => {
    const target = menu();
    setMenu(null);
    if (target) beginCreateProject(target.hostId, target.kind, target.id);
  };
  const attachMenuTargetToProject = () => {
    const target = menu();
    setMenu(null);
    if (target) beginAttachProject(target.hostId, target.kind, target.id);
  };
  const openProjectFromMenu = (projectId: string) => {
    const target = menu();
    setMenu(null);
    openProject(target?.hostId ?? normalizeHostId(null), projectId);
  };

  const toggleDone = (hostId: string) => {
    setDoneOpenByHost((prev) => ({ ...prev, [hostId]: !prev[hostId] }));
  };

  const renderHostSessions = (host: () => HostDescriptor) => {
    const hostId = () => host().id;
    const st = () => daemon.stateFor(hostId());
    const home = () => st().status?.home ?? "";
    const links = createMemo(() => linksBySession(st().prs, st().routines));
    const grouped = createMemo(() =>
      groupSessions({
        sessions: st().sessions,
        rooms: slots.rooms ? st().rooms : [],
        links: links(),
        routines: st().routines,
        query: query(),
      }),
    );
    const hostCount = createMemo(
      () => grouped().groups.reduce((sum, g) => sum + g.items.length, 0) + grouped().done.length,
    );
    const hostIsEmpty = () => grouped().groups.length === 0 && grouped().done.length === 0;
    const doneOpen = () => Boolean(doneOpenByHost()[hostId()]);

    const sessionRow = (session: () => SessionSummary, divided: () => boolean) => {
      const linkedPrs = () => links().prs.get(session().id) ?? [];
      return (
        <SessionRow
          hostId={hostId()}
          session={session()}
          prs={linkedPrs()}
          items={links().items.get(session().id) ?? []}
          branches={sessionBranches(session(), linkedPrs(), st().repoView)}
          home={home()}
          projectId={session().project_id ?? null}
          approvals={st().approvals[session().id]?.length ?? 0}
          elicitations={st().elicitations[session().id]?.length ?? 0}
          unread={isUnread(hostId(), session())}
          draft={rowHasDraft(hostId(), "session", session().id)}
          divided={divided}
          selected={isSelected({ kind: "session", id: session().id, hostId: hostId() })}
          onSelect={() => select({ kind: "session", id: session().id, hostId: hostId() })}
          openMenu={(x, y) => openMenu(hostId(), "session", session().id, x, y)}
          mobile={mobile()}
          swipeOpen={isSwipeOpen(hostId(), "session", session().id)}
          onSwipeOpenChange={(open) => setSwipeOpen(hostId(), "session", session().id, open)}
          onRemove={() => removeTarget(hostId(), "session", session().id)}
          onCreateProject={() => beginCreateProject(hostId(), "session", session().id)}
          onAttachProject={() => beginAttachProject(hostId(), "session", session().id)}
          onOpenProject={(pid) => openProject(hostId(), pid)}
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
              hostId={hostId()}
              room={room()}
              home={home()}
              projectId={room().project_id ?? null}
              approvals={st().roomDetails[room().id]?.approvals?.length ?? 0}
              elicitations={st().roomDetails[room().id]?.elicitations?.length ?? 0}
              draft={rowHasDraft(hostId(), "room", room().id)}
              divided={divided}
              selected={isSelected({ kind: "room", id: room().id, hostId: hostId() })}
              onSelect={() => select({ kind: "room", id: room().id, hostId: hostId() })}
              openMenu={(x, y) => openMenu(hostId(), "room", room().id, x, y)}
              mobile={mobile()}
              swipeOpen={isSwipeOpen(hostId(), "room", room().id)}
              onSwipeOpenChange={(open) => setSwipeOpen(hostId(), "room", room().id, open)}
              onRemove={() => removeTarget(hostId(), "room", room().id)}
              onCreateProject={() => beginCreateProject(hostId(), "room", room().id)}
              onAttachProject={() => beginAttachProject(hostId(), "room", room().id)}
              onOpenProject={(pid) => openProject(hostId(), pid)}
            />
          )}
        </Match>
      </Switch>
    );

    return (
      <HostSection
        view="sessions"
        host={host()}
        count={hostCount()}
        bare={!daemon.hasRemotes()}
        bodyClass="space-y-4"
        action={
          <Show when={host().isLocal || daemon.hostStore(hostId()) !== null}>
            <button
              type="button"
              title={`New session on ${host().name}`}
              aria-label={`New session on ${host().name}`}
              onClick={() => newSession.open({ hostId: hostId() })}
              class="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <PhosphorIcon name="plus" class="h-3 w-3" />
            </button>
          </Show>
        }
      >
        <Show
          when={!hostIsEmpty()}
          fallback={
            <Show
              when={st().loaded}
              fallback={
                <ListSkeleton
                  label={daemon.hasRemotes() ? `Loading sessions on ${host().name}` : "Loading sessions"}
                  rows={daemon.hasRemotes() ? 2 : 5}
                />
              }
            >
              <Show
                when={!daemon.hasRemotes()}
                fallback={
                  <div class="px-2.5 py-2 text-xs text-muted-foreground">
                    {query().trim() ? "No matching sessions." : "No active sessions."}
                  </div>
                }
              >
                <div data-sessions-empty="" class="flex flex-col items-center justify-center gap-3 py-14 text-center">
                  <div class="text-sm font-semibold text-foreground">
                    {query().trim() ? "No sessions match" : "No active sessions"}
                  </div>
                  <div class="max-w-xs text-xs text-muted-foreground">
                    Start an ACP session for structured chat, tool calls and inline approvals, or a PTY TUI agent.
                  </div>
                  <UiButton size="lg" onClick={() => newSession.open({ hostId: hostId() })}>
                    <PhosphorIcon name="plus" class="h-4 w-4" /> New session
                  </UiButton>
                </div>
              </Show>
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
                onClick={() => toggleDone(hostId())}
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
      </HostSection>
    );
  };

  const connectedHostCount = createMemo(
    () => daemon.hosts().filter((h) => h.connectionState === "open").length,
  );
  const hostPillLabel = () =>
    daemon.hasRemotes() ? `${connectedHostCount()}/${daemon.hosts().length} hosts` : daemon.activeHost().name;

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
              <span class="truncate">{hostPillLabel()}</span>
            </span>
          </div>
          <div class="flex min-w-0 flex-wrap items-center gap-1.5">
            <Show when={slots.rooms}>
              {(rooms) => (
                <UiButton
                  variant="secondary"
                  size="sm"
                  onClick={() => rooms().openBotsManager(selectionHostId(nav.selection()))}
                  title="Manage bots & personas"
                >
                  <PhosphorIcon name="robot" class="h-3.5 w-3.5" /> {totalBotsCount() > 0 ? totalBotsCount() : "Bots"}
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

      <div
        class="scroll-touch min-h-0 flex-1 space-y-4 overflow-x-hidden overflow-y-auto px-3.5 py-3 pointer-fine:px-2.5"
        onScroll={() => setSwipeOpenKey(null)}
      >
        <For each={daemon.hosts()} keyed={(h) => h.id}>
          {(host) => renderHostSessions(host)}
        </For>
      </div>

      <Show when={menu()}>
        {(m) => {
          const projectId = () => {
            const st = daemon.stateFor(m().hostId);
            return m().kind === "session"
              ? (st.sessions.find((x) => x.id === m().id)?.project_id ?? null)
              : (st.rooms.find((r) => r.id === m().id)?.project_id ?? null);
          };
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
      <DeleteSessionOverlay
        session={pendingDelete()?.session ?? null}
        hostId={pendingDelete()?.hostId}
        onClose={() => setDeleteSessionTarget(null)}
      />
      <Show when={slots.rooms}>
        <DeleteRoomOverlay
          room={pendingDeleteRoom()?.room ?? null}
          hostId={pendingDeleteRoom()?.hostId}
          onClose={() => setDeleteRoomTarget(null)}
        />
      </Show>
      <CreateProjectOverlay
        open={createProjectTarget() !== null}
        hostId={createProjectTarget()?.hostId}
        onOpenChange={(open) => {
          if (!open) setCreateProjectTarget(null);
        }}
        fromSessionId={createProjectTarget()?.kind === "session" ? createProjectTarget()!.id : null}
        fromRoomId={createProjectTarget()?.kind === "room" ? createProjectTarget()!.id : null}
        onCreated={(detail, hostId) => {
          setCreateProjectTarget(null);
          void daemon.refreshSessions(hostId);
          void daemon.refreshRooms(hostId);
          void daemon.refreshProjects(hostId);
          nav.open(projectHash(detail.project.id, hostId));
        }}
      />
      <AttachToProjectOverlay
        open={attachProjectTarget() !== null}
        hostId={attachProjectTarget()?.hostId}
        onOpenChange={(open) => {
          if (!open) setAttachProjectTarget(null);
        }}
        sessionId={attachProjectTarget()?.kind === "session" ? attachProjectTarget()!.id : null}
        roomId={attachProjectTarget()?.kind === "room" ? attachProjectTarget()!.id : null}
        onAttached={() => {
          const hid = attachProjectTarget()?.hostId;
          setAttachProjectTarget(null);
          void daemon.refreshSessions(hid);
          void daemon.refreshRooms(hid);
          void daemon.refreshProjects(hid);
        }}
      />
    </div>
  );
}
