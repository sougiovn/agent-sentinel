import { Portal } from "@solidjs/web";
import type { JSX } from "@solidjs/web";
import { Show, createEffect, createSignal } from "solid-js";

/**
 * Floating right-side tooltip for items in a collapsed rail or border handle. Uses a Portal with
 * fixed viewport coordinates so it is never clipped by `overflow-y-auto` on the rail.
 */
export function RailTooltip(props: {
  label: string;
  enabled: boolean;
  class?: string;
  children: JSX.Element;
}) {
  const [pos, setPos] = createSignal<{ left: number; top: number } | null>(null);
  let anchorEl: HTMLDivElement | undefined;

  createEffect(
    () => props.enabled,
    (enabled) => {
      if (!enabled) setPos(null);
    },
  );

  function show() {
    if (!props.enabled || !anchorEl) return;
    const rect = anchorEl.getBoundingClientRect();
    setPos({ left: rect.right + 10, top: rect.top + rect.height / 2 });
  }

  function hide() {
    setPos(null);
  }

  return (
    <div
      ref={anchorEl}
      class={props.class ?? "w-full"}
      onPointerEnter={show}
      onPointerLeave={hide}
      onPointerDown={hide}
      onFocusIn={show}
      onFocusOut={hide}
    >
      {props.children}
      <Show when={props.enabled && pos()}>
        {(p) => (
          <Portal>
            <div
              role="tooltip"
              data-rail-tooltip=""
              style={{ left: `${p().left}px`, top: `${p().top}px` }}
              class="pointer-events-none fixed z-50 flex -translate-y-1/2 items-center rounded-md border border-border bg-popover px-2.5 py-1 text-xs font-medium whitespace-nowrap text-popover-foreground shadow-lg"
            >
              <span>{props.label}</span>
            </div>
          </Portal>
        )}
      </Show>
    </div>
  );
}
