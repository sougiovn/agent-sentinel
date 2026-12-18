import { For, Show, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { LeashIcon } from "../../components/LeashIcon";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { UiButton } from "../../components/primitives";
import { PromptFileChips } from "../../components/PromptFileChips";
import type { QueuedPrompt } from "../../daemon/generated/protocol";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import {
  QUEUED_SWIPE_REVEAL_PX,
  clampQueuedSwipeOffset,
  decideQueuedSwipeAxis,
  queuedSwipeFullThreshold,
  resolveQueuedSwipeOutcome,
} from "../../lib/queued-swipe";
import type { SwipeAxisDecision } from "../../lib/swipe";
import { leashPromptLabel } from "../../lib/timeline";
import { CommandMentions } from "./CommandMentions";
import { ImageAttachments } from "./timeline";

const INLINE_ACTION_BTN =
  "flex h-6 w-6 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:bg-accent hover:text-foreground active:bg-accent active:text-foreground disabled:opacity-40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

function QueuedBubbleContent(props: {
  item: QueuedPrompt;
  leashLabel: string | null;
  commands: string[];
  onOpenImage: (url: string) => void;
}) {
  return (
    <div
      data-queued-bubble=""
      aria-disabled="true"
      class={[
        "relative min-w-0 space-y-2 border border-dashed px-3.5 py-2.5 pr-8 leading-relaxed",
        props.leashLabel
          ? "w-full max-w-[92%] rounded-2xl border-accent-gold/35 bg-accent-gold-soft/30 text-[13px] text-foreground/70 pointer-fine:max-w-2xl pointer-fine:text-[12px]"
          : "max-w-[88%] rounded-2xl rounded-br-sm border-border/70 bg-accent/45 text-[14px] text-foreground/65 pointer-fine:max-w-3xl pointer-fine:text-[13px]",
      ].join(" ")}
    >
      <Show when={props.leashLabel}>
        {(label) => (
          <div data-queued-source={props.item.source} class="flex items-center gap-1.5 text-xs">
            <LeashIcon class="h-4 w-4 opacity-80" />
            <span class="font-semibold text-action/85">Leash</span>
            <span class="truncate text-muted-foreground">· {label()}</span>
          </div>
        )}
      </Show>
      <Show when={(props.item.images?.length ?? 0) > 0}>
        <ImageAttachments images={props.item.images ?? []} onOpenImage={props.onOpenImage} class="opacity-80" />
      </Show>
      <Show when={(props.item.files?.length ?? 0) > 0}>
        <div class="opacity-80">
          <PromptFileChips files={props.item.files ?? []} />
        </div>
      </Show>
      <Show when={props.item.text.trim().length > 0}>
        <div class="whitespace-pre-wrap break-words">
          <CommandMentions text={props.item.text} commands={props.commands} />
        </div>
      </Show>
      <span
        data-queued-clock=""
        title="Waiting in queue"
        class="pointer-events-none absolute bottom-2 right-2.5 text-muted-foreground/80"
      >
        <PhosphorIcon name="clock" class="h-3.5 w-3.5" label="Waiting in queue" />
      </span>
    </div>
  );
}

function MobileSwipeQueuedRow(props: {
  item: QueuedPrompt;
  leashLabel: string | null;
  commands: string[];
  busy: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onEdit: (item: QueuedPrompt) => void;
  onRemove: (item: QueuedPrompt) => void;
  onOpenImage: (url: string) => void;
}) {
  const [rowEl, setRowEl] = createSignal<HTMLDivElement | undefined>();
  const [offset, setOffset] = createSignal(0);
  const [dragging, setDragging] = createSignal(false);
  const [removing, setRemoving] = createSignal(false);

  const rowWidth = () => Math.max(rowEl()?.clientWidth ?? window.innerWidth, 240);
  const willRemove = () => removing() || offset() >= queuedSwipeFullThreshold(rowWidth());
  const actionsVisible = () => props.open || offset() > 4;

  createEffect(
    () => props.open,
    (isOpen) => {
      if (untrack(dragging) || untrack(removing)) return;
      setOffset(isOpen ? QUEUED_SWIPE_REVEAL_PX : 0);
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

    const onTouchStart = (e: TouchEvent) => {
      if (props.busy || removing() || e.touches.length !== 1) return;
      // Let taps on the revealed action buttons go straight through.
      if (e.target instanceof Element && e.target.closest("[data-queued-swipe-actions]")) return;
      const touch = e.touches[0]!;
      tracking = true;
      axis = "pending";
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
      }
      if (e.cancelable) e.preventDefault();
      const now = performance.now();
      const dt = now - lastTime;
      if (dt > 0) {
        velocityLeft = velocityLeft * 0.35 + (-(touch.clientX - lastX) / dt) * 0.65;
        lastX = touch.clientX;
        lastTime = now;
      }
      setOffset(clampQueuedSwipeOffset(startOffset - dx, rowWidth()));
    };

    const finish = (cancelled: boolean) => {
      if (!tracking) return;
      tracking = false;
      const wasHorizontal = axis === "horizontal";
      axis = "pending";
      setDragging(false);
      if (!wasHorizontal) return;
      const outcome = resolveQueuedSwipeOutcome({
        offsetX: offset(),
        rowWidth: rowWidth(),
        velocityLeftPxPerMs: velocityLeft,
        wasOpen: startOffset > 0,
        cancelled,
      });
      if (outcome === "remove") {
        setRemoving(true);
        setOffset(rowWidth());
        props.onOpenChange(false);
        props.onRemove(props.item);
      } else if (outcome === "open") {
        setOffset(QUEUED_SWIPE_REVEAL_PX);
        props.onOpenChange(true);
      } else {
        setOffset(0);
        props.onOpenChange(false);
      }
    };

    const onTouchEnd = () => finish(false);
    const onTouchCancel = () => finish(true);

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchCancel, { passive: true });
    onCleanup(() => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchCancel);
    });
  });

  return (
    <div
      ref={setRowEl}
      data-queued-prompt={props.item.id}
      data-swipe-ignore="true"
      data-swipe-open={props.open ? "true" : "false"}
      class="relative overflow-hidden"
    >
      <div
        data-queued-swipe-actions=""
        aria-hidden={!props.open ? "true" : undefined}
        class={[
          "absolute inset-y-0 right-0 flex items-center gap-1.5 pl-2 transition-opacity duration-150",
          actionsVisible() ? "opacity-100" : "opacity-0",
          props.open ? "pointer-events-auto" : "pointer-events-none",
        ].join(" ")}
      >
        <Show when={!willRemove()}>
          <button
            type="button"
            disabled={props.busy}
            tabindex={props.open ? 0 : -1}
            aria-label="Edit queued prompt"
            onClick={() => {
              props.onOpenChange(false);
              props.onEdit(props.item);
            }}
            class="flex h-full max-h-14 w-[52px] cursor-pointer touch-manipulation flex-col items-center justify-center gap-0.5 rounded-xl border border-border bg-secondary text-[10px] font-medium text-foreground active:bg-accent disabled:opacity-40"
          >
            <PhosphorIcon name="pencil-simple" class="h-4 w-4" />
            <span>Edit</span>
          </button>
        </Show>
        <button
          type="button"
          disabled={props.busy}
          tabindex={props.open ? 0 : -1}
          aria-label="Remove queued prompt"
          onClick={() => {
            props.onOpenChange(false);
            props.onRemove(props.item);
          }}
          class={[
            "flex h-full max-h-14 cursor-pointer touch-manipulation flex-col items-center justify-center gap-0.5 rounded-xl bg-status-error text-[10px] font-medium text-white transition-[width] duration-150 active:bg-status-error/85 disabled:opacity-40",
            willRemove() ? "w-24" : "w-[52px]",
          ].join(" ")}
        >
          <PhosphorIcon name="x" class="h-4 w-4" />
          <span>{willRemove() ? "Cancel" : "Remove"}</span>
        </button>
      </div>

      <div
        data-queued-swipe-surface=""
        onClick={() => {
          if (props.open) props.onOpenChange(false);
        }}
        class={[
          "relative z-10 flex w-full",
          props.leashLabel ? "justify-center" : "justify-end",
        ].join(" ")}
        style={{
          transform: offset() > 0 ? `translateX(-${offset()}px)` : "translateX(0px)",
          transition: dragging() ? "none" : "transform 240ms cubic-bezier(0.32, 0.72, 0, 1)",
        }}
      >
        <QueuedBubbleContent
          item={props.item}
          leashLabel={props.leashLabel}
          commands={props.commands}
          onOpenImage={props.onOpenImage}
        />
      </div>
    </div>
  );
}

/**
 * Confirmation prompt shown inline above waiting queued prompts when a turn stops or errors
 * with items still in the queue (shadcn AI Elements Confirmation layout).
 */
function PausedQueueConfirmation(props: {
  count: number;
  canRetry: boolean;
  busy: boolean;
  onRetry: () => void;
  onRunNext: () => void;
  onClear: () => void;
}) {
  return (
    <div
      data-queue-paused-confirmation=""
      role="region"
      aria-label="Queue paused"
      class="flex flex-wrap items-center gap-3 rounded-xl border border-accent-gold/45 bg-card/95 px-3 py-2.5 shadow-sm"
    >
      <div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-accent-gold/40 bg-accent-gold-soft/55 text-action">
        <PhosphorIcon name="clock" class="h-4 w-4" />
      </div>
      <div class="min-w-0 flex-1">
        <div class="text-xs font-semibold text-foreground">Queue paused</div>
        <div class="text-[11px] text-muted-foreground">
          {props.count} {props.count === 1 ? "prompt" : "prompts"} waiting in the queue.
        </div>
      </div>
      <div class="flex flex-wrap items-center gap-1.5">
        <UiButton variant="outline" size="sm" disabled={props.busy} onClick={() => props.onClear()}>
          Clear
        </UiButton>
        <Show when={props.canRetry}>
          <UiButton variant="secondary" size="sm" disabled={props.busy} onClick={() => props.onRetry()}>
            <PhosphorIcon name="arrows-clockwise" class="mr-1 h-3 w-3" />
            Retry
          </UiButton>
        </Show>
        <UiButton variant="default" size="sm" disabled={props.busy} onClick={() => props.onRunNext()}>
          <PhosphorIcon name="play" class="mr-1 h-3 w-3" />
          Run next
        </UiButton>
      </div>
    </div>
  );
}

/**
 * Inline queued prompts anchored at the bottom of the chat timeline so incoming tool calls
 * and agent output stay above them until each queued prompt is actually dispatched.
 */
export function QueuedMessages(props: {
  queue: QueuedPrompt[];
  turnActive: boolean;
  canRetry: boolean;
  busy: boolean;
  commands: string[];
  onEdit: (item: QueuedPrompt) => void;
  onRemove: (item: QueuedPrompt) => void;
  onRetry: () => void;
  onRunNext: () => void;
  onClear: () => void;
  onOpenImage: (url: string) => void;
}) {
  const bp = useBreakpoint();
  const [openSwipeId, setOpenSwipeId] = createSignal<string | null>(null);

  createEffect(
    () => props.queue.map((q) => q.id).join(","),
    () => {
      const id = untrack(openSwipeId);
      if (id && !props.queue.some((q) => q.id === id)) setOpenSwipeId(null);
    },
  );

  return (
    <Show when={props.queue.length > 0}>
      <div data-prompt-queue="" class="space-y-2.5">
        <Show when={!props.turnActive}>
          <PausedQueueConfirmation
            count={props.queue.length}
            canRetry={props.canRetry}
            busy={props.busy}
            onRetry={props.onRetry}
            onRunNext={props.onRunNext}
            onClear={props.onClear}
          />
        </Show>

        <For each={props.queue} keyed={(q) => q.id}>
          {(item) => {
            const leashLabel = createMemo(() => leashPromptLabel(item().source));
            return (
              <Show
                when={bp.isWide()}
                fallback={
                  <MobileSwipeQueuedRow
                    item={item()}
                    leashLabel={leashLabel()}
                    commands={props.commands}
                    busy={props.busy}
                    open={openSwipeId() === item().id}
                    onOpenChange={(open) => setOpenSwipeId(open ? item().id : openSwipeId() === item().id ? null : openSwipeId())}
                    onEdit={props.onEdit}
                    onRemove={props.onRemove}
                    onOpenImage={props.onOpenImage}
                  />
                }
              >
                <div
                  data-queued-prompt={item().id}
                  class={["flex flex-col", leashLabel() ? "items-center" : "items-end"].join(" ")}
                >
                  <QueuedBubbleContent
                    item={item()}
                    leashLabel={leashLabel()}
                    commands={props.commands}
                    onOpenImage={props.onOpenImage}
                  />
                  <div
                    data-queued-actions=""
                    class={["mt-0.5 flex items-center gap-0.5", leashLabel() ? "" : "mr-1"].join(" ")}
                  >
                    <button
                      type="button"
                      disabled={props.busy}
                      onClick={() => props.onEdit(item())}
                      aria-label="Edit queued prompt"
                      title="Edit queued prompt"
                      class={INLINE_ACTION_BTN}
                    >
                      <PhosphorIcon name="pencil-simple" class="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={props.busy}
                      onClick={() => props.onRemove(item())}
                      aria-label="Remove queued prompt"
                      title="Cancel queued prompt"
                      class={`${INLINE_ACTION_BTN} hover:bg-status-error/15 hover:text-status-error active:bg-status-error/20 active:text-status-error`}
                    >
                      <PhosphorIcon name="x" class="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </Show>
            );
          }}
        </For>
      </div>
    </Show>
  );
}
