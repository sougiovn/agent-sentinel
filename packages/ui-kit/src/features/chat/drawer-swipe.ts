import { blurActiveTextInput, hasOpenModalOrBlocker } from "../../components/swipe-dom";
import {
  SWIPE_EDGE_ZONE_PX,
  decideRightDrawerOpenAxis,
  shouldCompleteDrawerSwipe,
  type SwipeAxisDecision,
} from "../../lib/swipe";

function shouldYield(target: EventTarget | null, boundary: HTMLElement, startX: number, viewportWidth: number): boolean {
  // A swipe that starts at the right edge always opens the drawer.
  if (startX >= viewportWidth - SWIPE_EDGE_ZONE_PX) return false;
  if (!(target instanceof Element)) return false;
  let cur: Element | null = target;
  while (cur && cur !== boundary) {
    if (cur instanceof HTMLElement) {
      const tag = cur.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        cur.isContentEditable ||
        cur.classList.contains("sentinel-term-host") ||
        cur.dataset.swipeIgnore === "true"
      ) {
        return true;
      }
      // Horizontal scrollers that can still scroll right keep the gesture.
      if (cur.scrollWidth > cur.clientWidth + 2) {
        const ox = window.getComputedStyle(cur).overflowX;
        if ((ox === "auto" || ox === "scroll") && cur.scrollLeft < cur.scrollWidth - cur.clientWidth - 1) return true;
      }
    }
    cur = cur.parentElement;
  }
  return false;
}

export interface DrawerSwipeOptions {
  /** False while the drawer or another layer is open. */
  enabled: () => boolean;
  /** 0..1 while dragging, null when idle. */
  onProgress: (progress: number | null, settling: boolean) => void;
  onOpen: () => void;
}

/** A right-to-left swipe anywhere on `el` pulls the actions drawer open. Returns the cleanup. */
export function attachDrawerSwipe(el: HTMLElement, options: DrawerSwipeOptions): { cancel: () => void; dispose: () => void } {
  let tracking = false;
  let axis: SwipeAxisDecision = "pending";
  let startX = 0;
  let startY = 0;
  let offset = 0;
  let lastX = 0;
  let lastTime = 0;
  let velocity = 0;
  let animating = false;
  let settleTimer: number | null = null;

  const clearTimer = () => {
    if (settleTimer !== null) window.clearTimeout(settleTimer);
    settleTimer = null;
  };
  const cancel = () => {
    clearTimer();
    animating = false;
    tracking = false;
    axis = "pending";
    options.onProgress(null, false);
  };
  const drawerWidth = () => Math.min(Math.max(el.clientWidth, window.innerWidth, 1) * 0.86, 340);

  const onTouchStart = (e: TouchEvent) => {
    if (animating || !options.enabled() || e.touches.length !== 1 || hasOpenModalOrBlocker()) {
      tracking = false;
      return;
    }
    const touch = e.touches[0]!;
    if (shouldYield(e.target, el, touch.clientX, Math.max(el.clientWidth, window.innerWidth, 1))) return;
    tracking = true;
    axis = "pending";
    startX = lastX = touch.clientX;
    startY = touch.clientY;
    offset = 0;
    lastTime = performance.now();
    velocity = 0;
  };

  const onTouchMove = (e: TouchEvent) => {
    if (!tracking || animating || e.touches.length !== 1) return;
    const touch = e.touches[0]!;
    const dx = touch.clientX - startX;
    if (axis === "pending") {
      const decision = decideRightDrawerOpenAxis(dx, touch.clientY - startY);
      if (decision === "pending") return;
      axis = decision;
      if (axis === "vertical") {
        tracking = false;
        return;
      }
      blurActiveTextInput();
    }
    if (e.cancelable) e.preventDefault();
    const now = performance.now();
    const dt = now - lastTime;
    if (dt > 0) {
      velocity = velocity * 0.35 + (-(touch.clientX - lastX) / dt) * 0.65;
      lastX = touch.clientX;
      lastTime = now;
    }
    const width = drawerWidth();
    offset = Math.max(0, Math.min(width, -dx));
    options.onProgress(offset / width, false);
  };

  const finish = (cancelled: boolean) => {
    if (!tracking) return;
    tracking = false;
    const wasHorizontal = axis === "horizontal";
    axis = "pending";
    if (!wasHorizontal) return;
    const complete = shouldCompleteDrawerSwipe({
      offsetX: offset,
      drawerWidth: drawerWidth(),
      velocityPxPerMs: velocity,
      cancelled,
    });
    animating = true;
    clearTimer();
    options.onProgress(complete ? 1 : 0, true);
    if (complete) options.onOpen();
    settleTimer = window.setTimeout(
      () => {
        settleTimer = null;
        animating = false;
        options.onProgress(null, false);
      },
      complete ? 210 : 200,
    );
  };
  const onTouchEnd = () => finish(false);
  const onTouchCancel = () => finish(true);

  el.addEventListener("touchstart", onTouchStart, { passive: true });
  el.addEventListener("touchmove", onTouchMove, { passive: false });
  el.addEventListener("touchend", onTouchEnd, { passive: true });
  el.addEventListener("touchcancel", onTouchCancel, { passive: true });
  return {
    cancel,
    dispose() {
      clearTimer();
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchCancel);
    },
  };
}
