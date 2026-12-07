import { Show, createEffect } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useBreakpoint } from "../hooks/useBreakpoint";
import { useShellChrome } from "./chrome";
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
  /** Tailwind width of the list pane on wide screens. */
  listWidth?: string;
  class?: string;
}

const SNAP = "200ms cubic-bezier(0.22, 1, 0.36, 1)";

/**
 * List and detail side by side on wide screens; on narrow ones the detail is pushed over the
 * list and hides the shell's tabs while it is shown.
 */
export function SplitView(props: SplitViewProps) {
  const bp = useBreakpoint();
  const chrome = useShellChrome();
  let listEl: HTMLDivElement | undefined;
  let scrimEl: HTMLDivElement | undefined;

  createEffect(
    () => props.hasDetail && !bp.isWide(),
    (pushed) => (pushed && chrome ? chrome.hold() : undefined),
  );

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
      <div data-split="side-by-side" class={["flex h-full min-h-0 overflow-hidden", props.class ?? ""].join(" ")}>
        <div class={["flex min-h-0 shrink-0 flex-col border-r border-border", props.listWidth ?? "w-80"].join(" ")}>
          {props.list}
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
