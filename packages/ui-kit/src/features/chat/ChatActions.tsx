import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { JSX } from "@solidjs/web";
import { Popover, PopoverContent, PopoverTrigger } from "@ui-sdk/solid";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import type { SessionUsage } from "../../daemon/generated/protocol";
import { contextUsagePercent, formatTokenCount } from "../../lib/format";
import { contextStrokeColor } from "./SessionInfo";

export const CHAT_ACTIONS_PANEL_STORAGE_KEY = "leash_chat_actions_panel_width";
export const CHAT_ACTIONS_INLINE_MIN_WIDTH = 600;
const PANEL_EASE = "duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]";

const PANEL_MIN_WIDTH = 280;
const PANEL_MIN_LEFT = 320;
const PANEL_MAX_WIDTH = 640;
const PANEL_MAX_RATIO = 0.55;
const PANEL_FALLBACK_MAX_WIDTH = 480;

function readSavedPanelWidth(): number | null {
  try {
    const raw = window.localStorage.getItem(CHAT_ACTIONS_PANEL_STORAGE_KEY);
    if (raw === null) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function writeSavedPanelWidth(width: number | null) {
  try {
    if (width === null) window.localStorage.removeItem(CHAT_ACTIONS_PANEL_STORAGE_KEY);
    else window.localStorage.setItem(CHAT_ACTIONS_PANEL_STORAGE_KEY, String(Math.round(width)));
  } catch {
    // localStorage can be unavailable in private or sandboxed contexts.
  }
}

/** Measures an element's width, reacting to resizes (0 until first measured). */
export function useElementWidth(el: () => HTMLElement | null) {
  const [width, setWidth] = createSignal(0);
  createEffect(el, (node) => {
    if (!node) {
      setWidth(0);
      return;
    }
    const measure = () => {
      const w = node.getBoundingClientRect().width;
      if (w > 0) setWidth(w);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(node);
    onCleanup(() => ro.disconnect());
  });
  return width;
}

/** Panel icon shared by the topbar actions trigger. */
function ActionsPanelGlyph(props: { class?: string }) {
  return (
    <svg viewBox="0 0 36 36" class={props.class ?? "h-5 w-5"} aria-hidden="true">
      <path d="M20.5 12h3a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-3V12Z" fill="currentColor" fill-opacity="0.28" />
      <rect x="10.5" y="12" width="15" height="12" rx="2" fill="none" stroke="currentColor" stroke-width="1.5" />
      <line x1="20.5" y1="12" x2="20.5" y2="24" stroke="currentColor" stroke-width="1.5" />
    </svg>
  );
}

/**
 * Small context-window ring plus muted percentage, shown beside the desktop topbar
 * actions button. Clicking it opens the token-usage overlay.
 */
export function ChatContextIndicator(props: {
  usage: SessionUsage | null | undefined;
}) {
  const percent = createMemo(() => contextUsagePercent(props.usage ?? null));
  const used = () => props.usage?.context_used ?? null;
  const radius = 5.25;
  const circumference = 2 * Math.PI * radius;
  const ratio = () => {
    const p = percent();
    return p === null ? 0 : Math.max(0, Math.min(1, p / 100));
  };
  const pctLabel = () => (percent() === null ? "" : `${Math.round(percent()!)}%`);
  const title = () => {
    const p = percent();
    if (p === null || used() === null) return "Context usage";
    return `Context: ${formatTokenCount(used())} of ${formatTokenCount(props.usage?.context_size)} tokens (${pctLabel()})`;
  };
  return (
    <Show when={percent() !== null && used() !== null ? true : false}>
      <PopoverTrigger
        data-chat-context=""
        data-chat-context-trigger=""
        aria-label={`${title()}. Show token stats`}
        class="inline-flex h-9 shrink-0 cursor-pointer touch-manipulation items-center justify-center gap-2 rounded-lg border border-transparent px-3 text-xs text-muted-foreground transition-colors select-none hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 active:bg-accent data-[open]:bg-accent data-[open]:text-foreground"
      >
        <svg viewBox="0 0 16 16" class="h-4 w-4 shrink-0" aria-hidden="true">
          <circle cx="8" cy="8" r={radius} fill="none" stroke="currentColor" stroke-opacity="0.22" stroke-width="1.5" />
          <Show when={ratio() > 0}>
            <circle
              cx="8"
              cy="8"
              r={radius}
              fill="none"
              stroke={contextStrokeColor(percent())}
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-dasharray={`${circumference}`}
              stroke-dashoffset={`${circumference * (1 - ratio())}`}
              transform="rotate(-90 8 8)"
              class="transition-[stroke-dashoffset,stroke] duration-300 ease-out"
            />
          </Show>
        </svg>
        <span class="font-mono tabular-nums">{pctLabel()}</span>
      </PopoverTrigger>
    </Show>
  );
}

/** Contextual topbar content for an open session or room chat. */
export function ChatTopbarActions(props: {
  open: boolean;
  onToggle: () => void;
  usage?: SessionUsage | null;
  contextContent: () => JSX.Element;
}) {
  return (
    <div data-chat-topbar-actions="" class="flex items-center gap-2">
      <Show when={props.usage !== undefined}>
        <Popover presentation="popover">
          <ChatContextIndicator usage={props.usage} />
          <PopoverContent
            data-context-usage-popover=""
            side="bottom"
            align="end"
            sideOffset={8}
            collisionPadding={8}
            class="z-50 max-h-[min(70vh,520px)] w-80 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-lg border border-border bg-popover p-3 text-xs text-foreground shadow-xl outline-none"
          >
            {props.contextContent()}
          </PopoverContent>
        </Popover>
      </Show>
      <button
        type="button"
        data-chat-actions-trigger=""
        aria-label={props.open ? "Close actions" : "Open actions"}
        aria-expanded={props.open ? "true" : "false"}
        onClick={() => props.onToggle()}
        class={[
          "inline-flex h-9 w-9 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:h-10 pointer-coarse:w-10",
          props.open
            ? "border-ring bg-accent text-foreground"
            : "border-border bg-secondary text-secondary-foreground hover:bg-accent active:bg-accent",
        ].join(" ")}
      >
        <ActionsPanelGlyph class="h-5 w-5" />
      </button>
    </div>
  );
}

/**
 * Inline actions rail inside a wide chat's main section (same resizable behavior as the
 * Projects node detail panel). Narrow and too-narrow detail layouts keep the overlay drawer.
 */
export function ChatActionsPanel(props: {
  open: boolean;
  hostWidth: () => number;
  title: string;
  eyebrow?: string;
  onClose: () => void;
  children: JSX.Element;
}) {
  const [savedWidth, setSavedWidth] = createSignal<number | null>(readSavedPanelWidth());
  const [dragWidth, setDragWidth] = createSignal<number | null>(null);
  const [resizing, setResizing] = createSignal(false);
  const [asideEl, setAsideEl] = createSignal<HTMLElement | null>(null);
  let stopDrag: (() => void) | null = null;

  onCleanup(() => stopDrag?.());

  const maxWidth = (containerW = props.hostWidth()) => {
    if (!(containerW > 0)) return PANEL_FALLBACK_MAX_WIDTH;
    return Math.max(
      PANEL_MIN_WIDTH,
      Math.min(PANEL_MAX_WIDTH, containerW - PANEL_MIN_LEFT, Math.floor(containerW * PANEL_MAX_RATIO)),
    );
  };

  const clampWidth = (raw: number, containerW = props.hostWidth()) => {
    const upper = maxWidth(containerW);
    return Math.round(Math.max(PANEL_MIN_WIDTH, Math.min(raw, upper)));
  };

  const defaultWidth = (containerW = props.hostWidth()) =>
    clampWidth(Math.round(Math.max(300, Math.min(420, containerW * 0.38))), containerW);

  const resolvedWidth = () => {
    const raw = dragWidth() ?? savedWidth();
    return raw === null ? defaultWidth() : clampWidth(raw);
  };

  const saveWidth = (next: number | null) => {
    setSavedWidth(next);
    writeSavedPanelWidth(next);
  };

  const liveHostWidth = () => {
    const measured = props.hostWidth();
    if (measured > 0) return measured;
    const parentW = asideEl()?.parentElement?.getBoundingClientRect().width ?? 0;
    return parentW > 0 ? parentW : 0;
  };

  const onResizePointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    stopDrag?.();

    const hostWidth = liveHostWidth();
    const startWidth = resolvedWidth();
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
      const liveHost = liveHostWidth() > 0 ? liveHostWidth() : hostWidth;
      // The handle sits on the left edge of a right-hand panel, so dragging left widens it.
      const next = clampWidth(startWidth - (ev.clientX - startX), liveHost);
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
      if (commit && moved) saveWidth(current);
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

  const onResizeDblClick = () => saveWidth(null);

  const onResizeKeyDown = (e: KeyboardEvent) => {
    const cur = resolvedWidth();
    const step = e.shiftKey ? 32 : 16;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      saveWidth(clampWidth(cur + step));
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      saveWidth(clampWidth(cur - step));
    } else if (e.key === "Home") {
      e.preventDefault();
      saveWidth(PANEL_MIN_WIDTH);
    } else if (e.key === "End") {
      e.preventDefault();
      saveWidth(maxWidth());
    } else if (e.key === "0" || e.key === "Backspace") {
      e.preventDefault();
      saveWidth(null);
    }
  };

  return (
    <aside
      ref={setAsideEl}
      data-chat-actions-rail=""
      data-chat-actions-panel={props.open ? "" : undefined}
      data-open={props.open ? "true" : "false"}
      aria-hidden={!props.open ? "true" : undefined}
      inert={!props.open ? true : undefined}
      data-resizing={resizing() ? "true" : undefined}
      style={{ width: props.open ? `${resolvedWidth()}px` : "0px" }}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || document.querySelector('[role="dialog"]')) return;
        e.preventDefault();
        e.stopPropagation();
        props.onClose();
      }}
      class={[
        "relative flex h-full min-h-0 shrink-0 flex-col",
        props.open ? "border-l border-border" : "pointer-events-none border-l-0",
        resizing() ? "" : `transition-[width] ${PANEL_EASE}`,
      ].join(" ")}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize actions panel"
        aria-valuemin={PANEL_MIN_WIDTH}
        aria-valuemax={maxWidth()}
        aria-valuenow={Math.round(resolvedWidth())}
        tabindex={0}
        data-chat-actions-resize=""
        onPointerDown={onResizePointerDown}
        onDblClick={onResizeDblClick}
        onKeyDown={onResizeKeyDown}
        class="group/resize absolute inset-y-0 left-0 z-10 w-2.5 -translate-x-1/2 cursor-col-resize touch-none select-none focus-visible:outline-none"
      >
        <span
          aria-hidden="true"
          class={[
            "mx-auto block h-full w-0.5 transition-colors duration-150",
            resizing() ? "bg-ring" : "bg-transparent group-hover/resize:bg-ring/60 group-focus-visible/resize:bg-ring/70",
          ].join(" ")}
        />
      </div>
      <div class="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden">
        <div
          data-chat-actions-slide=""
          style={{ width: `${resolvedWidth()}px` }}
          class={[
            "flex h-full min-h-0 shrink-0 flex-col bg-card transition-[opacity,transform]",
            PANEL_EASE,
            props.open ? "translate-x-0 opacity-100" : "pointer-events-none translate-x-3 opacity-0",
          ].join(" ")}
        >
          <div class="flex shrink-0 items-start justify-between gap-3 border-b border-border/70 px-4 py-3">
            <div class="min-w-0">
              <Show when={props.eyebrow}>
                <div class="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{props.eyebrow}</div>
              </Show>
              <div class="truncate text-base font-semibold text-foreground" title={props.title}>
                {props.title}
              </div>
            </div>
            <button
              type="button"
              onClick={props.onClose}
              data-chat-actions-close=""
              class="flex h-8 w-8 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-full bg-secondary text-muted-foreground hover:bg-accent active:bg-accent"
              aria-label="Close actions"
            >
              <PhosphorIcon name="x" class="h-4 w-4" />
            </button>
          </div>
          <div data-chat-actions-scroll="" class="scroll-touch min-h-0 flex-1 overflow-y-auto px-4 py-3">
            {props.children}
          </div>
        </div>
      </div>
    </aside>
  );
}
