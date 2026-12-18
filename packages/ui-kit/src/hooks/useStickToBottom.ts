import { createEffect, createSignal, onCleanup, untrack, type Accessor } from "solid-js";

export interface UseStickToBottomOptions {
  /** Only observe and auto-scroll while the scroll pane is visible. */
  active: Accessor<boolean>;
  /** Reactive value whose changes should re-snap to bottom when pinned. */
  trigger?: Accessor<unknown>;
}

/**
 * Sticks a chat timeline to its bottom as new messages, status rows ("Working…"),
 * tool calls, or bottom dock overlays grow, while immediately yielding when the user scrolls
 * away to read earlier messages.
 */
export function useStickToBottom(opts: UseStickToBottomOptions) {
  const [pinned, setPinned] = createSignal(true);
  const [scrollEl, setScrollEl] = createSignal<HTMLDivElement | null>(null);
  const [contentEl, setContentEl] = createSignal<HTMLDivElement | null>(null);

  let lastClientHeight = 0;
  let lastScrollHeight = 0;
  let lastScrollTop = 0;
  let programmaticScroll = false;
  let rafId: number | null = null;
  let smoothTimer: ReturnType<typeof setTimeout> | null = null;

  function clearPending() {
    if (rafId !== null && typeof cancelAnimationFrame !== "undefined") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (smoothTimer !== null) {
      clearTimeout(smoothTimer);
      smoothTimer = null;
    }
  }
  onCleanup(clearPending);

  function syncSnapshot(el: HTMLDivElement) {
    lastClientHeight = el.clientHeight;
    lastScrollHeight = el.scrollHeight;
    lastScrollTop = el.scrollTop;
  }

  function snapNow() {
    const el = untrack(scrollEl);
    if (!el) return;
    programmaticScroll = true;
    el.scrollTop = el.scrollHeight;
    syncSnapshot(el);
    queueMicrotask(() => {
      if (smoothTimer === null) programmaticScroll = false;
    });
  }

  function scheduleSnap() {
    snapNow();
    if (typeof requestAnimationFrame === "undefined") return;
    if (rafId !== null) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
      rafId = null;
      if (untrack(pinned) && untrack(opts.active)) snapNow();
    });
  }

  function scrollToBottom(smooth = false) {
    clearPending();
    setPinned(true);
    const el = untrack(scrollEl);
    if (!el) return;
    if (smooth) {
      programmaticScroll = true;
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      smoothTimer = setTimeout(() => {
        smoothTimer = null;
        programmaticScroll = false;
        if (untrack(pinned) && untrack(opts.active)) snapNow();
      }, 600);
    } else {
      scheduleSnap();
    }
  }

  function onUserIntentUp() {
    if (!programmaticScroll) return;
    if (smoothTimer !== null) {
      clearTimeout(smoothTimer);
      smoothTimer = null;
    }
    programmaticScroll = false;
  }

  function onWheel(e: WheelEvent) {
    if (e.deltaY < 0) onUserIntentUp();
  }

  function onTouchStart() {
    onUserIntentUp();
  }

  function onScroll() {
    const el = untrack(scrollEl);
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;

    // A container resize (e.g. iOS keyboard or window resize) is not the user scrolling away.
    if (lastClientHeight > 0 && el.clientHeight !== lastClientHeight) {
      if (untrack(pinned)) {
        snapNow();
        return;
      }
      syncSnapshot(el);
      return;
    }

    // While a programmatic scroll (instant snap or "Latest" smooth scroll) is in flight,
    // ignore intermediate frames so we never falsely unpin before arriving at the bottom.
    if (programmaticScroll) {
      if (distance < 4) {
        if (smoothTimer !== null) {
          clearTimeout(smoothTimer);
          smoothTimer = null;
        }
        programmaticScroll = false;
      }
      syncSnapshot(el);
      return;
    }

    // Content grew while scrollTop did not change: keep sticking if pinned.
    if (el.scrollHeight > lastScrollHeight && Math.abs(el.scrollTop - lastScrollTop) < 2) {
      if (untrack(pinned)) {
        snapNow();
        return;
      }
      syncSnapshot(el);
      return;
    }

    const scrolledUp = el.scrollTop < lastScrollTop - 1;
    syncSnapshot(el);

    if (scrolledUp && distance > 24) {
      setPinned(false);
    } else if (distance < 24) {
      setPinned(true);
    } else if (distance >= 72) {
      setPinned(false);
    }
  }

  // Re-snap whenever tracked reactive content/status/dock state changes while pinned.
  createEffect(
    () => ({ active: opts.active(), trigger: opts.trigger?.() }),
    ({ active }) => {
      if (active && untrack(pinned)) scheduleSnap();
    },
  );

  // Observe both viewport resizes (scrollEl) and content growth (contentEl: streaming text,
  // "Working…", tool calls, expanded cards, loaded images).
  createEffect(
    () => (opts.active() ? { el: scrollEl(), content: contentEl() } : null),
    (targets) => {
      if (!targets?.el) return;
      const { el, content } = targets;
      syncSnapshot(el);
      if (untrack(pinned)) scheduleSnap();
      if (typeof ResizeObserver === "undefined") return;
      const ro = new ResizeObserver(() => {
        if (!untrack(opts.active)) return;
        if (untrack(pinned)) {
          snapNow();
        } else {
          syncSnapshot(el);
        }
      });
      ro.observe(el);
      if (content) ro.observe(content, { box: "border-box" });
      return () => ro.disconnect();
    },
  );

  return {
    pinned,
    setPinned,
    scrollRef: (el: HTMLDivElement) => setScrollEl(el),
    contentRef: (el: HTMLDivElement) => setContentEl(el),
    scrollToBottom,
    onScroll,
    onWheel,
    onTouchStart,
  };
}
