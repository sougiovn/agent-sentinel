import { onSettled } from "solid-js";
import type { JSX } from "@solidjs/web";
import {
  SWIPE_EDGE_ZONE_PX,
  decideSwipeAxis,
  shouldCompleteSwipeBack,
  type SwipeAxisDecision,
} from "@sentinel/ui-kit/lib";

function hasOpenModalOrBlocker(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(
    document.querySelector('[role="dialog"], [data-swipe-block="true"]'),
  );
}

function shouldYieldToTarget(
  target: EventTarget | null,
  boundary: HTMLElement,
  startX: number,
): boolean {
  // Always allow starting right at the left screen edge
  if (startX <= SWIPE_EDGE_ZONE_PX) return false;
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

      // Yield to horizontally scrollable containers that are not scrolled all the way left
      if (cur.scrollWidth > cur.clientWidth + 2) {
        const style = window.getComputedStyle(cur);
        const ox = style.overflowX;
        if ((ox === "auto" || ox === "scroll") && cur.scrollLeft > 1) {
          return true;
        }
      }
    }
    cur = cur.parentElement;
  }

  return false;
}

export function SwipeBackView(props: {
  enabled?: boolean;
  edgeOnly?: boolean;
  onBack: () => void;
  onDragProgress?: (progress: number | null) => void;
  class?: string;
  children?: JSX.Element;
}) {
  let containerEl: HTMLDivElement | undefined;

  onSettled(() => {
    const el = containerEl;
    if (!el) return;

    let tracking = false;
    let axis: SwipeAxisDecision = "pending";
    let startX = 0;
    let startY = 0;
    let currentOffset = 0;
    let lastX = 0;
    let lastTime = 0;
    let velocity = 0;
    let animating = false;
    let settleTimer: number | null = null;

    const clearSettleTimer = () => {
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
        settleTimer = null;
      }
    };

    const resetTransformImmediate = () => {
      el.style.transition = "";
      el.style.transform = "";
      el.style.boxShadow = "";
      el.style.willChange = "";
    };

    const onTouchStart = (e: TouchEvent) => {
      if (animating || props.enabled === false) return;
      if (e.touches.length !== 1) {
        tracking = false;
        return;
      }
      if (hasOpenModalOrBlocker()) return;

      const touch = e.touches[0]!;
      const x = touch.clientX;
      const y = touch.clientY;

      if (props.edgeOnly && x > SWIPE_EDGE_ZONE_PX) return;
      if (shouldYieldToTarget(e.target, el, x)) return;

      tracking = true;
      axis = "pending";
      startX = x;
      startY = y;
      currentOffset = 0;
      lastX = x;
      lastTime = performance.now();
      velocity = 0;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!tracking || animating || e.touches.length !== 1) return;

      const touch = e.touches[0]!;
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;

      if (axis === "pending") {
        const decision = decideSwipeAxis(dx, dy);
        if (decision === "pending") return;
        axis = decision;
        if (axis === "vertical") {
          tracking = false;
          return;
        }
        // Locked into horizontal swipe-back
        el.style.transition = "none";
        el.style.willChange = "transform";
        el.style.boxShadow = "-10px 0 30px rgba(0, 0, 0, 0.55)";
        // Dismiss active virtual keyboard cleanly if user starts swiping back
        if (
          document.activeElement instanceof HTMLElement &&
          (document.activeElement.tagName === "TEXTAREA" ||
            document.activeElement.tagName === "INPUT")
        ) {
          document.activeElement.blur();
        }
      }

      if (axis === "horizontal") {
        if (e.cancelable) e.preventDefault();
        const now = performance.now();
        const dt = now - lastTime;
        if (dt > 0) {
          const instantV = (touch.clientX - lastX) / dt;
          velocity = velocity * 0.35 + instantV * 0.65;
          lastX = touch.clientX;
          lastTime = now;
        }
        const width = Math.max(el.clientWidth, window.innerWidth, 1);
        currentOffset = Math.max(0, Math.min(width, dx));
        el.style.transform = `translate3d(${currentOffset}px, 0, 0)`;
        props.onDragProgress?.(Math.min(1, currentOffset / width));
      }
    };

    const finishGesture = (cancelled: boolean) => {
      if (!tracking) return;
      tracking = false;

      if (axis !== "horizontal") {
        axis = "pending";
        return;
      }

      const width = Math.max(el.clientWidth, window.innerWidth, 1);
      const complete = shouldCompleteSwipeBack({
        offsetX: currentOffset,
        viewportWidth: width,
        velocityPxPerMs: velocity,
        cancelled,
      });

      animating = true;
      el.style.transition = "transform 200ms cubic-bezier(0.22, 1, 0.36, 1)";

      if (complete) {
        el.style.transform = `translate3d(${width}px, 0, 0)`;
        props.onDragProgress?.(1);
        clearSettleTimer();
        settleTimer = window.setTimeout(() => {
          animating = false;
          props.onDragProgress?.(null);
          resetTransformImmediate();
          props.onBack();
        }, 190);
      } else {
        el.style.transform = "translate3d(0px, 0, 0)";
        props.onDragProgress?.(0);
        clearSettleTimer();
        settleTimer = window.setTimeout(() => {
          animating = false;
          props.onDragProgress?.(null);
          resetTransformImmediate();
        }, 210);
      }

      axis = "pending";
    };

    const onTouchEnd = () => finishGesture(false);
    const onTouchCancel = () => finishGesture(true);

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchCancel, { passive: true });

    return () => {
      clearSettleTimer();
      props.onDragProgress?.(null);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchCancel);
    };
  });

  return (
    <div
      ref={containerEl}
      class={["flex h-full w-full min-h-0 flex-col bg-background", props.class ?? ""].join(" ")}
    >
      {props.children}
    </div>
  );
}
