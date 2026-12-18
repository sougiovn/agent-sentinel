import { Dialog, DialogBackdrop, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/solid";
import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { JSX } from "@solidjs/web";
import { decideSwipeAxis, shouldCompleteDrawerSwipe, type SwipeAxisDecision } from "../lib/swipe";
import { PhosphorIcon } from "./PhosphorIcon";

/**
 * A panel from the right edge. `dragOpenProgress` lets a parent drive it open with a finger
 * (0..1); once open it follows a rightward swipe to close.
 */
export function SideDrawer(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  dragOpenProgress?: number | null;
  dragOpenSettling?: boolean;
  children?: JSX.Element;
}) {
  const [enteredByDrag, setEnteredByDrag] = createSignal(false);
  const [closeDragProgress, setCloseDragProgress] = createSignal<number | null>(null);
  const [closeDragSettling, setCloseDragSettling] = createSignal(false);
  const [panelEl, setPanelEl] = createSignal<HTMLDivElement | undefined>(undefined);

  const isDragOpen = createMemo(() => props.dragOpenProgress != null);
  const isRendered = createMemo(() => props.open || isDragOpen());

  let closeTimer: number | null = null;
  const clearCloseTimer = () => {
    if (closeTimer !== null) {
      window.clearTimeout(closeTimer);
      closeTimer = null;
    }
  };
  onCleanup(clearCloseTimer);

  createEffect(
    () => ({ open: props.open, dragging: isDragOpen() }),
    ({ open, dragging }) => {
      if (dragging) {
        setEnteredByDrag(true);
      } else if (!open) {
        clearCloseTimer();
        setEnteredByDrag(false);
        setCloseDragProgress(null);
        setCloseDragSettling(false);
      }
    },
  );

  // Interactive 1:1 rightward swipe-to-close while the drawer is open
  createEffect(
    () => ({ el: panelEl(), open: props.open }),
    ({ el, open }) => {
      if (!el || !open) return;

      let tracking = false;
      let axis: SwipeAxisDecision = "pending";
      let startX = 0;
      let startY = 0;
      let currentOffset = 0;
      let lastX = 0;
      let lastTime = 0;
      let velocity = 0;
      let animating = false;

      const onTouchStart = (e: TouchEvent) => {
        if (animating || props.dragOpenProgress != null || e.touches.length !== 1) {
          tracking = false;
          return;
        }
        const t = e.touches[0]!;
        tracking = true;
        axis = "pending";
        startX = t.clientX;
        startY = t.clientY;
        currentOffset = 0;
        lastX = t.clientX;
        lastTime = performance.now();
        velocity = 0;
      };

      const onTouchMove = (e: TouchEvent) => {
        if (!tracking || animating || e.touches.length !== 1) return;
        const t = e.touches[0]!;
        const dx = t.clientX - startX;
        const dy = t.clientY - startY;

        if (axis === "pending") {
          const decision = decideSwipeAxis(dx, dy);
          if (decision === "pending") return;
          axis = decision;
          if (axis === "vertical") {
            tracking = false;
            return;
          }
        }

        if (axis === "horizontal") {
          if (e.cancelable) e.preventDefault();
          const now = performance.now();
          const dt = now - lastTime;
          if (dt > 0) {
            const instantV = (t.clientX - lastX) / dt;
            velocity = velocity * 0.35 + instantV * 0.65;
            lastX = t.clientX;
            lastTime = now;
          }
          const width = Math.max(el.clientWidth, 240);
          currentOffset = Math.max(0, Math.min(width, dx));
          setCloseDragSettling(false);
          setCloseDragProgress(currentOffset / width);
        }
      };

      const finish = (cancelled: boolean) => {
        if (!tracking) return;
        tracking = false;
        if (axis !== "horizontal") {
          axis = "pending";
          return;
        }
        axis = "pending";

        const width = Math.max(el.clientWidth, 240);
        const shouldClose = shouldCompleteDrawerSwipe({
          offsetX: currentOffset,
          drawerWidth: width,
          velocityPxPerMs: velocity,
          cancelled,
        });

        animating = true;
        setCloseDragSettling(true);
        clearCloseTimer();

        if (shouldClose) {
          setCloseDragProgress(1);
          closeTimer = window.setTimeout(() => {
            closeTimer = null;
            animating = false;
            setCloseDragSettling(false);
            setCloseDragProgress(null);
            props.onOpenChange(false);
          }, 190);
        } else {
          setCloseDragProgress(0);
          closeTimer = window.setTimeout(() => {
            closeTimer = null;
            animating = false;
            setCloseDragSettling(false);
            setCloseDragProgress(null);
          }, 200);
        }
      };

      const onTouchEnd = () => finish(false);
      const onTouchCancel = () => finish(true);

      el.addEventListener("touchstart", onTouchStart, { passive: true });
      el.addEventListener("touchmove", onTouchMove, { passive: false });
      el.addEventListener("touchend", onTouchEnd, { passive: true });
      el.addEventListener("touchcancel", onTouchCancel, { passive: true });

      return () => {
        el.removeEventListener("touchstart", onTouchStart);
        el.removeEventListener("touchmove", onTouchMove);
        el.removeEventListener("touchend", onTouchEnd);
        el.removeEventListener("touchcancel", onTouchCancel);
      };
    },
  );

  const liveProgress = createMemo<number | null>(() => {
    if (props.dragOpenProgress != null) {
      return Math.max(0, Math.min(1, props.dragOpenProgress));
    }
    const closeP = closeDragProgress();
    if (closeP != null) {
      return Math.max(0, Math.min(1, 1 - closeP));
    }
    return null;
  });

  const liveSettling = createMemo(() => {
    if (props.dragOpenProgress != null) return Boolean(props.dragOpenSettling);
    if (closeDragProgress() != null) return closeDragSettling();
    return false;
  });

  const previewOnly = createMemo(() => !props.open && isDragOpen());

  return (
    <Dialog
      open={isRendered()}
      onOpenChange={(o) => {
        if (!o && props.open) props.onOpenChange(false);
      }}
    >
      <DialogBackdrop
        style={
          liveProgress() !== null
            ? {
                opacity: String(liveProgress()!),
                transition: liveSettling() ? "opacity 180ms ease-out" : "none",
              }
            : undefined
        }
        class={[
          "fixed inset-0 z-40 bg-black/45 dark:bg-black/75 backdrop-blur-xs",
          liveProgress() === null && !enteredByDrag() ? "animate-backdrop-fade-in" : "",
          previewOnly() ? "pointer-events-none" : "",
        ].join(" ")}
      />
      <DialogContent
        style={{
          top: "var(--app-offset-top, 0px)",
          height: "var(--app-height, 100dvh)",
          ...(liveProgress() !== null
            ? {
                transform: `translate3d(${(1 - liveProgress()!) * 100}%, 0, 0)`,
                transition: liveSettling()
                  ? "transform 200ms cubic-bezier(0.22, 1, 0.36, 1)"
                  : "none",
                "will-change": "transform",
              }
            : {}),
        }}
        class={[
          "fixed right-0 z-50 flex w-[min(86vw,340px)] lg:w-[380px] flex-col border-l border-border bg-card shadow-2xl safe-top safe-bottom safe-right",
          liveProgress() === null && !enteredByDrag() ? "animate-drawer-in-right" : "",
          previewOnly() ? "pointer-events-none" : "",
        ].join(" ")}
      >
        <div ref={setPanelEl} class="flex h-full min-h-0 flex-col">
          <div class="flex items-start justify-between gap-3 border-b border-border/70 px-4 py-3 shrink-0">
            <div class="min-w-0">
              <DialogTitle class="text-base font-semibold text-foreground">
                {props.title}
              </DialogTitle>
              <Show when={props.description}>
                {(desc) => (
                  <DialogDescription class="mt-0.5 truncate text-xs text-muted-foreground">
                    {desc()}
                  </DialogDescription>
                )}
              </Show>
            </div>
            <button
              type="button"
              onClick={() => props.onOpenChange(false)}
              class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-secondary text-muted-foreground active:bg-accent cursor-pointer touch-manipulation"
              aria-label="Close"
            >
              <PhosphorIcon name="x" class="h-4 w-4" />
            </button>
          </div>
          <div class="flex-1 min-h-0 overflow-y-auto scroll-touch px-4 py-3">
            {props.children}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
