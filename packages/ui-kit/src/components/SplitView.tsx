import { Show, createEffect, createSignal, onCleanup } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useBreakpoint } from "../hooks/useBreakpoint";
import { useHotkeys } from "../hooks/useHotkeys";
import { LIST_RAIL_MAX_RATIO, LIST_RAIL_MIN_WIDTH, useShellChrome } from "./chrome";
import { PhosphorIcon } from "./PhosphorIcon";
import { RailTooltip } from "./RailTooltip";
import { SwipeBackView } from "./SwipeBackView";

export interface SplitViewProps {
  list: JSX.Element;
  detail: JSX.Element;
  /** Whether something is selected; on narrow screens the detail is pushed over the list. */
  hasDetail: boolean;
  /** Back from the pushed detail (narrow screens): button or swipe from the left. */
  onBack: () => void;
  /** Shown in the detail pane on wide screens when nothing is selected. */
  empty?: JSX.Element;
  /** Off while a nested gesture (e.g. a tab pager) owns horizontal swipes. */
  swipeBack?: boolean;
  /** Default Tailwind width of the list pane on wide screens when no user width is saved. */
  listWidth?: string;
  /**
   * When set (e.g. `"sessions"`, `"prs"`), makes the wide list rail collapsible (right-border
   * bump/caret handle, `Cmd/Ctrl+Shift+/`, per-view persisted state) and resizable (drag right
   * border, shared persisted width across views, 220px min, 50% max, double-click to reset).
   * Omit for nested splits like the Diff file list.
   */
  railId?: string;
  class?: string;
}

const SNAP = "200ms cubic-bezier(0.22, 1, 0.36, 1)";
const RAIL_EASE = "duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]";

/**
 * List and detail side by side on wide screens; on narrow ones the detail is pushed over the
 * list and hides the shell's tabs while it is shown.
 */
export function SplitView(props: SplitViewProps) {
  const bp = useBreakpoint();
  const chrome = useShellChrome();
  const [localCollapsed, setLocalCollapsed] = createSignal(false);
  const [localWidth, setLocalWidth] = createSignal<number | null>(null);
  const [containerWidth, setContainerWidth] = createSignal(0);
  const [dragWidth, setDragWidth] = createSignal<number | null>(null);
  const [resizing, setResizing] = createSignal(false);
  const [splitEl, setSplitEl] = createSignal<HTMLDivElement | null>(null);
  let railEl: HTMLDivElement | undefined;
  let listEl: HTMLDivElement | undefined;
  let scrimEl: HTMLDivElement | undefined;
  let stopDrag: (() => void) | null = null;

  onCleanup(() => stopDrag?.());

  const collapsible = () => Boolean(props.railId);
  const collapsed = () => {
    const id = props.railId;
    if (!id) return false;
    return chrome ? chrome.listRailCollapsed(id) : localCollapsed();
  };
  const toggleRail = () => {
    const id = props.railId;
    if (!id) return;
    if (chrome) chrome.toggleListRail(id);
    else setLocalCollapsed((v) => !v);
  };

  const savedWidth = () => (chrome ? chrome.listRailWidth() : localWidth());
  const setSavedWidth = (next: number | null) => {
    if (chrome) chrome.setListRailWidth(next);
    else setLocalWidth(next);
  };

  const maxWidth = () => {
    const cw = containerWidth();
    if (cw <= 0) return null;
    return Math.max(LIST_RAIL_MIN_WIDTH, Math.floor(cw * LIST_RAIL_MAX_RATIO));
  };

  const clampWidth = (raw: number, liveContainerWidth?: number): number => {
    const cw = liveContainerWidth && liveContainerWidth > 0 ? liveContainerWidth : containerWidth();
    const upper = cw > 0 ? Math.max(LIST_RAIL_MIN_WIDTH, Math.floor(cw * LIST_RAIL_MAX_RATIO)) : null;
    const minClamped = Math.max(LIST_RAIL_MIN_WIDTH, raw);
    return Math.round(upper !== null ? Math.min(minClamped, upper) : minClamped);
  };

  const resolvedWidthPx = (): number | null => {
    if (!collapsible()) return null;
    const raw = dragWidth() ?? savedWidth();
    if (raw === null) return null;
    return clampWidth(raw);
  };

  // Track the split container width so the rail never exceeds 50% even as the window resizes.
  createEffect(
    () => (bp.isWide() && collapsible() ? splitEl() : null),
    (el) => {
      if (!el) return;
      const measure = () => {
        const w = el.getBoundingClientRect().width;
        if (w > 0) setContainerWidth(w);
      };
      measure();
      if (typeof ResizeObserver === "undefined") return;
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      onCleanup(() => ro.disconnect());
    },
  );

  createEffect(
    () => (bp.isWide() && props.railId ? props.railId : null),
    (id) => {
      if (!id || !chrome) return;
      const unregister = chrome.registerListRail(id);
      onCleanup(unregister);
    },
  );

  useHotkeys([
    {
      combo: "mod+shift+/",
      allowInEditable: true,
      when: () => bp.isWide() && collapsible(),
      handler: () => toggleRail(),
    },
  ]);

  createEffect(
    () => props.hasDetail && !bp.isWide(),
    (pushed) => (pushed && chrome ? chrome.hold() : undefined),
  );

  const onResizePointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || collapsed() || !collapsible()) return;
    e.preventDefault();
    stopDrag?.();

    const hostWidth = splitEl()?.getBoundingClientRect().width ?? containerWidth();
    if (hostWidth > 0) setContainerWidth(hostWidth);
    const startWidth = railEl?.getBoundingClientRect().width ?? resolvedWidthPx() ?? 320;
    const startX = e.clientX;
    let current = clampWidth(startWidth, hostWidth);
    let moved = false;

    const handleEl = e.currentTarget as HTMLElement | null;
    try {
      handleEl?.setPointerCapture?.(e.pointerId);
    } catch {
      // Synthetic pointer events in tests may not carry an active pointer id.
    }

    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    setResizing(true);
    setDragWidth(current);

    const onMove = (ev: PointerEvent) => {
      const liveHostWidth = splitEl()?.getBoundingClientRect().width ?? hostWidth;
      if (liveHostWidth > 0) setContainerWidth(liveHostWidth);
      const next = clampWidth(startWidth + (ev.clientX - startX), liveHostWidth);
      if (next !== current) {
        current = next;
        moved = true;
        setDragWidth(next);
      } else if (ev.clientX !== startX) {
        moved = true;
      }
    };

    const finish = (commit: boolean) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      try {
        if (handleEl?.hasPointerCapture?.(e.pointerId)) handleEl.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore if capture was already released.
      }
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      stopDrag = null;
      if (commit && moved) setSavedWidth(current);
      setDragWidth(null);
      setResizing(false);
    };

    const onUp = () => finish(true);
    const onCancel = () => finish(false);

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    stopDrag = () => finish(false);
  };

  const onResizeDblClick = () => {
    if (!collapsible()) return;
    setSavedWidth(null);
  };

  const onResizeKeyDown = (e: KeyboardEvent) => {
    if (!collapsible() || collapsed()) return;
    const cur = railEl?.getBoundingClientRect().width ?? resolvedWidthPx() ?? 320;
    const step = e.shiftKey ? 32 : 16;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setSavedWidth(clampWidth(cur - step));
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setSavedWidth(clampWidth(cur + step));
    } else if (e.key === "Home") {
      e.preventDefault();
      setSavedWidth(LIST_RAIL_MIN_WIDTH);
    } else if (e.key === "End") {
      const upper = maxWidth();
      if (upper !== null) {
        e.preventDefault();
        setSavedWidth(upper);
      }
    } else if (e.key === "0" || e.key === "Backspace") {
      e.preventDefault();
      setSavedWidth(null);
    }
  };

  // The list slides a little and the scrim fades while the detail is swiped away.
  const onDragProgress = (progress: number | null) => {
    if (!listEl || !scrimEl) return;
    if (progress === null) {
      listEl.style.transition = scrimEl.style.transition = "";
      listEl.style.transform = scrimEl.style.opacity = "";
      return;
    }
    const p = Math.max(0, Math.min(1, progress));
    const snapping = p === 0 || p === 1;
    listEl.style.transition = snapping ? `transform ${SNAP}` : "none";
    listEl.style.transform = `translate3d(${-20 * (1 - p)}%, 0, 0)`;
    scrimEl.style.transition = snapping ? `opacity ${SNAP}` : "none";
    scrimEl.style.opacity = String(1 - p);
  };

  const widthCls = () => props.listWidth ?? "w-80";

  return (
    <Show
      when={bp.isWide()}
      fallback={
        <div data-split="stacked" class={["relative flex h-full min-h-0 flex-col overflow-hidden", props.class ?? ""].join(" ")}>
          {/* The list stays mounted under the detail so going back keeps its scroll position. */}
          <div
            ref={listEl}
            aria-hidden={props.hasDetail ? "true" : undefined}
            inert={props.hasDetail ? true : undefined}
            class={["flex min-h-0 flex-1 flex-col", props.hasDetail ? "pointer-events-none select-none" : ""].join(" ")}
          >
            {props.list}
          </div>
          <Show when={props.hasDetail}>
            <div ref={scrimEl} class="pointer-events-none absolute inset-0 z-10 bg-black/45" />
            <div data-split-detail="" class="absolute inset-0 z-20 flex flex-col">
              <SwipeBackView enabled={props.swipeBack !== false} onBack={props.onBack} onDragProgress={onDragProgress}>
                {props.detail}
              </SwipeBackView>
            </div>
          </Show>
        </div>
      }
    >
      <div
        ref={(el) => setSplitEl(el)}
        data-split="side-by-side"
        class={["flex h-full min-h-0 overflow-hidden", props.class ?? ""].join(" ")}
      >
        <div
          ref={railEl}
          data-split-list=""
          data-rail-id={props.railId}
          data-collapsed={collapsible() ? (collapsed() ? "true" : "false") : undefined}
          data-resizing={resizing() ? "true" : undefined}
          style={{
            width: collapsed() ? undefined : resolvedWidthPx() !== null ? `${resolvedWidthPx()}px` : undefined,
          }}
          class={[
            "relative flex min-h-0 shrink-0",
            resizing() ? "" : `transition-[width] ${RAIL_EASE}`,
            collapsed() ? "w-0" : resolvedWidthPx() !== null ? "max-w-1/2" : `${widthCls()} max-w-1/2`,
          ].join(" ")}
        >
          <div
            class={[
              "flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden border-r transition-colors",
              RAIL_EASE,
              collapsed() ? "border-transparent" : "border-border",
            ].join(" ")}
          >
            <div
              aria-hidden={collapsed() ? "true" : undefined}
              inert={collapsed() ? true : undefined}
              style={{
                width: resolvedWidthPx() !== null ? `${resolvedWidthPx()}px` : undefined,
              }}
              class={[
                "flex h-full min-h-0 min-w-0 shrink-0 flex-col overflow-hidden transition-[opacity,transform]",
                RAIL_EASE,
                resolvedWidthPx() !== null ? "" : widthCls(),
                collapsed() ? "pointer-events-none -translate-x-3 opacity-0" : "translate-x-0 opacity-100",
              ].join(" ")}
            >
              {props.list}
            </div>
          </div>

          <Show when={collapsible() && !collapsed()}>
            <div
              role="separator"
              tabindex={0}
              aria-orientation="vertical"
              aria-label="Resize list panel"
              aria-valuemin={LIST_RAIL_MIN_WIDTH}
              aria-valuemax={maxWidth() ?? undefined}
              aria-valuenow={resolvedWidthPx() ?? undefined}
              data-list-rail-resize={props.railId}
              onPointerDown={onResizePointerDown}
              onDblClick={onResizeDblClick}
              onKeyDown={onResizeKeyDown}
              class="group/resize absolute inset-y-0 right-0 z-10 w-2 translate-x-1/2 cursor-col-resize touch-none select-none focus-visible:outline-none"
            >
              <span
                aria-hidden="true"
                class={[
                  "mx-auto block h-full w-0.5 transition-colors duration-150",
                  resizing()
                    ? "bg-ring"
                    : "bg-transparent group-hover/resize:bg-ring/60 group-focus-visible/resize:bg-ring/70",
                ].join(" ")}
              />
            </div>
          </Show>

          <Show when={collapsible()}>
            <RailTooltip
              label={collapsed() ? "Expand" : "Collapse"}
              enabled
              class="absolute left-full top-1/2 z-20 -ml-px -translate-y-1/2"
            >
              <button
                type="button"
                data-list-rail-toggle={props.railId}
                onClick={toggleRail}
                aria-expanded={collapsed() ? "false" : "true"}
                aria-label={collapsed() ? "Expand" : "Collapse"}
                class={[
                  "group/bump relative flex h-10 w-2.5 cursor-pointer items-center justify-center rounded-r-md border border-l-0 border-border bg-card/95 text-muted-foreground shadow-xs transition-[width,background-color,color,box-shadow] before:absolute before:-inset-y-2 before:-right-2.5 before:-left-1.5 before:content-[''] hover:w-5 hover:bg-accent hover:text-foreground hover:shadow-md focus-visible:w-5 focus-visible:bg-accent focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  RAIL_EASE,
                ].join(" ")}
              >
                <span
                  aria-hidden="true"
                  class={[
                    "h-3.5 w-0.5 rounded-full bg-muted-foreground/45 transition-opacity",
                    RAIL_EASE,
                    "group-hover/bump:opacity-0 group-focus-visible/bump:opacity-0",
                  ].join(" ")}
                />
                <PhosphorIcon
                  name="caret-left"
                  class={[
                    "pointer-events-none absolute h-3 w-3 opacity-0 transition-[transform,opacity] group-hover/bump:opacity-100 group-focus-visible/bump:opacity-100",
                    RAIL_EASE,
                    collapsed() ? "rotate-180" : "rotate-0",
                  ].join(" ")}
                />
              </button>
            </RailTooltip>
          </Show>
        </div>

        <div data-split-detail="" class="flex min-h-0 min-w-0 flex-1 flex-col">
          <Show
            when={props.hasDetail}
            fallback={
              props.empty ?? (
                <div class="flex flex-1 items-center justify-center text-xs text-muted-foreground">
                  Nothing selected
                </div>
              )
            }
          >
            {props.detail}
          </Show>
        </div>
      </div>
    </Show>
  );
}
