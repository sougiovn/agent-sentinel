import { createEffect, onSettled } from "solid-js";
import type { JSX } from "@solidjs/web";
import {
  SWIPE_EDGE_ZONE_PX,
  decideBidirectionalSwipeAxis,
  resolveSwipeTabIndex,
  type SwipeAxisDecision,
} from "@sentinel/ui-kit/lib";

function hasOpenModalOrBlocker(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(
    document.querySelector('[role="dialog"], [data-swipe-block="true"]'),
  );
}

function isInteractiveTarget(target: EventTarget | null, boundary: HTMLElement): boolean {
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
        cur.dataset.swipeIgnore === "true"
      ) {
        return true;
      }
    }
    cur = cur.parentElement;
  }
  return false;
}

function shouldYieldToHorizontalScroll(
  target: EventTarget | null,
  boundary: HTMLElement,
  startX: number,
  dx: number,
  viewportWidth: number,
): boolean {
  // Always allow starting near the edge matching the swipe direction so wide
  // code blocks or diff hunks never trap the user inside a tab.
  if (dx > 0 && startX <= SWIPE_EDGE_ZONE_PX) return false;
  if (dx < 0 && startX >= viewportWidth - SWIPE_EDGE_ZONE_PX) return false;
  if (!(target instanceof Element)) return false;

  let cur: Element | null = target;
  while (cur && cur !== boundary) {
    if (cur instanceof HTMLElement && cur.scrollWidth > cur.clientWidth + 2) {
      const style = window.getComputedStyle(cur);
      const ox = style.overflowX;
      if (ox === "auto" || ox === "scroll") {
        if (dx > 0 && cur.scrollLeft > 1) {
          return true;
        }
        if (dx < 0 && cur.scrollLeft < cur.scrollWidth - cur.clientWidth - 1) {
          return true;
        }
      }
    }
    cur = cur.parentElement;
  }

  return false;
}

export function SwipeTabPager(props: {
  activeIndex: number;
  tabCount: number;
  onIndexChange: (nextIndex: number) => void;
  onRevealIndex?: (index: number) => void;
  class?: string;
  children?: JSX.Element;
}) {
  let viewportEl: HTMLDivElement | undefined;
  let trackEl: HTMLDivElement | undefined;
  let hasMountedPosition = false;
  let dragging = false;

  // Keep track aligned whenever activeIndex changes (via tap or swipe)
  createEffect(
    () => props.activeIndex,
    (idx) => {
      const track = trackEl;
      if (!track || dragging) return;
      track.style.transition = hasMountedPosition
        ? "transform 240ms cubic-bezier(0.22, 1, 0.36, 1)"
        : "none";
      track.style.transform = `translate3d(-${idx * 100}%, 0, 0)`;
      hasMountedPosition = true;
    },
  );

  onSettled(() => {
    const viewport = viewportEl;
    const track = trackEl;
    if (!viewport || !track) return;

    // Ensure initial resting position without animation
    track.style.transition = "none";
    track.style.transform = `translate3d(-${props.activeIndex * 100}%, 0, 0)`;
    hasMountedPosition = true;

    let tracking = false;
    let axis: SwipeAxisDecision = "pending";
    let startX = 0;
    let startY = 0;
    let startTarget: EventTarget | null = null;
    let currentOffset = 0;
    let lastX = 0;
    let lastTime = 0;
    let velocity = 0;

    const revealAdjacentForDx = (dx: number) => {
      const idx = props.activeIndex;
      if (dx < 0 && idx < props.tabCount - 1) {
        props.onRevealIndex?.(idx + 1);
      } else if (dx > 0 && idx > 0) {
        props.onRevealIndex?.(idx - 1);
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        tracking = false;
        return;
      }
      if (hasOpenModalOrBlocker()) return;
      if (isInteractiveTarget(e.target, viewport)) return;

      const touch = e.touches[0]!;
      tracking = true;
      axis = "pending";
      startX = touch.clientX;
      startY = touch.clientY;
      startTarget = e.target;
      currentOffset = 0;
      lastX = touch.clientX;
      lastTime = performance.now();
      velocity = 0;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!tracking || e.touches.length !== 1) return;

      const touch = e.touches[0]!;
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      const width = Math.max(viewport.clientWidth, window.innerWidth, 1);

      if (axis === "pending") {
        const decision = decideBidirectionalSwipeAxis(dx, dy);
        if (decision === "pending") return;

        if (decision === "vertical") {
          axis = "vertical";
          tracking = false;
          return;
        }

        // At leftmost tab swiping right: yield completely so parent SwipeBackView can pop the session
        if (dx > 0 && props.activeIndex === 0) {
          axis = "vertical";
          tracking = false;
          return;
        }

        // At rightmost tab swiping left: no tab to the right
        if (dx < 0 && props.activeIndex >= props.tabCount - 1) {
          axis = "vertical";
          tracking = false;
          return;
        }

        // Respect inner horizontal scroll containers (wide code blocks / diff hunks)
        if (shouldYieldToHorizontalScroll(startTarget, viewport, startX, dx, width)) {
          axis = "vertical";
          tracking = false;
          return;
        }

        axis = "horizontal";
        dragging = true;
        revealAdjacentForDx(dx);
        track.style.transition = "none";

        // Dismiss active virtual keyboard when switching tabs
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

        const minDx = props.activeIndex < props.tabCount - 1 ? -width : 0;
        const maxDx = props.activeIndex > 0 ? width : 0;
        currentOffset = Math.max(minDx, Math.min(maxDx, dx));

        revealAdjacentForDx(currentOffset);

        const baseX = -props.activeIndex * width;
        track.style.transform = `translate3d(${baseX + currentOffset}px, 0, 0)`;
      }
    };

    const finishGesture = (cancelled: boolean) => {
      if (!tracking) return;
      tracking = false;

      if (axis !== "horizontal") {
        axis = "pending";
        return;
      }

      dragging = false;
      const width = Math.max(viewport.clientWidth, window.innerWidth, 1);
      const nextIndex = resolveSwipeTabIndex({
        currentIndex: props.activeIndex,
        tabCount: props.tabCount,
        offsetX: currentOffset,
        viewportWidth: width,
        velocityPxPerMs: velocity,
        cancelled,
      });

      track.style.transition = "transform 240ms cubic-bezier(0.22, 1, 0.36, 1)";
      track.style.transform = `translate3d(-${nextIndex * 100}%, 0, 0)`;

      axis = "pending";
      currentOffset = 0;

      if (nextIndex !== props.activeIndex) {
        props.onIndexChange(nextIndex);
      }
    };

    const onTouchEnd = () => finishGesture(false);
    const onTouchCancel = () => finishGesture(true);

    viewport.addEventListener("touchstart", onTouchStart, { passive: true });
    viewport.addEventListener("touchmove", onTouchMove, { passive: false });
    viewport.addEventListener("touchend", onTouchEnd, { passive: true });
    viewport.addEventListener("touchcancel", onTouchCancel, { passive: true });

    return () => {
      dragging = false;
      viewport.removeEventListener("touchstart", onTouchStart);
      viewport.removeEventListener("touchmove", onTouchMove);
      viewport.removeEventListener("touchend", onTouchEnd);
      viewport.removeEventListener("touchcancel", onTouchCancel);
    };
  });

  return (
    <div
      ref={viewportEl}
      data-swipe-tab-pager="true"
      class={[
        "relative flex-1 min-h-0 min-w-0 w-full overflow-hidden",
        props.class ?? "",
      ].join(" ")}
    >
      <div
        ref={trackEl}
        data-swipe-tab-track="true"
        style={{
          "grid-template-columns": `repeat(${props.tabCount}, 100%)`,
          "grid-template-rows": "minmax(0, 1fr)",
        }}
        class="grid h-full w-full min-h-0 will-change-transform"
      >
        {props.children}
      </div>
    </div>
  );
}
