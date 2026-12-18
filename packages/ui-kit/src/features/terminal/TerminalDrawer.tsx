import { For, Show, createEffect, createSignal, lazy, onSettled } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useShellChrome } from "../../components/chrome";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { UiButton } from "../../components/primitives";
import { SwipeBackView } from "../../components/SwipeBackView";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import type { FeatureSlots } from "../context";
import { useTerminalDrawer } from "./controller";
import { Deferred } from "../../components/Deferred";

// wterm and libghostty are the heaviest dependencies; load them when a terminal is first shown.
const TerminalView = lazy(() => import("./TerminalView"), { export: "TerminalView" });

export interface TerminalDrawerProps {
  /** The view the drawer sits under (wide) or the full-screen terminal covers (narrow). */
  children?: JSX.Element;
  /** Initial drawer height on wide screens, in percent of the area. */
  defaultSize?: number;
}

const HISTORY_STATE = "terminal";
const MIN_SIZE = 15;
const MAX_SIZE = 80;
const SNAP = "200ms cubic-bezier(0.22, 1, 0.36, 1)";

function historyState(): { sentinelNav?: string } | null {
  try {
    return window.history.state as { sentinelNav?: string } | null;
  } catch {
    return null;
  }
}

function EmptyTerminals(props: { onSpawn: () => void; class?: string }) {
  return (
    <div data-terminal-empty="" class={["flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-xs text-muted-foreground", props.class ?? ""].join(" ")}>
      <span>No terminal open.</span>
      <UiButton size="sm" variant="secondary" onClick={() => props.onSpawn()}>
        + Launch Shell
      </UiButton>
    </div>
  );
}

/**
 * The open terminals around a view. Wide screens get a resizable bottom drawer with a tab per
 * terminal; narrow ones a full-screen terminal pushed over the view, closed by the back button,
 * an edge swipe or the system back gesture. Needs a `TerminalDrawerProvider` above it.
 */
export function TerminalDrawer(props: TerminalDrawerProps) {
  const drawer = useTerminalDrawer();
  const bp = useBreakpoint();
  const chrome = useShellChrome();
  const [size, setSize] = createSignal(props.defaultSize ?? 35);

  let rootEl: HTMLDivElement | undefined;
  let baseEl: HTMLDivElement | undefined;
  let scrimEl: HTMLDivElement | undefined;
  let pushedEntry = false;
  let ignoreNextPop = false;

  const narrowOpen = () => drawer.isOpen() && !bp.isWide();

  // The full-screen terminal gets a history entry so the system back gesture closes it.
  createEffect(narrowOpen, (on) => {
    if (on) {
      if (historyState()?.sentinelNav !== HISTORY_STATE) {
        try {
          window.history.pushState({ sentinelNav: HISTORY_STATE }, "");
          pushedEntry = true;
        } catch {
          // history can be unavailable in restricted contexts
        }
      }
      return chrome?.hold();
    }
    if (pushedEntry && historyState()?.sentinelNav === HISTORY_STATE) {
      ignoreNextPop = true;
      window.history.back();
    }
    pushedEntry = false;
  });

  onSettled(() => {
    const onPop = () => {
      if (ignoreNextPop) {
        ignoreNextPop = false;
        return;
      }
      if (pushedEntry && historyState()?.sentinelNav !== HISTORY_STATE) {
        pushedEntry = false;
        drawer.hide();
      }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  });

  const onDragProgress = (progress: number | null) => {
    if (!baseEl || !scrimEl) return;
    if (progress === null) {
      baseEl.style.transition = scrimEl.style.transition = "";
      baseEl.style.transform = scrimEl.style.opacity = "";
      return;
    }
    const p = Math.max(0, Math.min(1, progress));
    const snapping = p === 0 || p === 1;
    baseEl.style.transition = snapping ? `transform ${SNAP}` : "none";
    baseEl.style.transform = `translate3d(${-20 * (1 - p)}%, 0, 0)`;
    scrimEl.style.transition = snapping ? `opacity ${SNAP}` : "none";
    scrimEl.style.opacity = String(1 - p);
  };

  const startResize = (e: PointerEvent) => {
    const handle = e.currentTarget as HTMLElement;
    const rect = rootEl?.getBoundingClientRect();
    if (!rect || rect.height === 0) return;
    e.preventDefault();
    handle.setPointerCapture?.(e.pointerId);
    const move = (ev: PointerEvent) => {
      const pct = ((rect.bottom - ev.clientY) / rect.height) * 100;
      setSize(Math.max(MIN_SIZE, Math.min(MAX_SIZE, pct)));
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };

  const spawn = () => void drawer.spawn();

  const wideDrawer = () => (
    <>
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize terminal drawer"
        data-terminal-resize=""
        onPointerDown={startResize}
        class="h-1 shrink-0 cursor-row-resize touch-none bg-border transition-colors hover:bg-ring"
      />
      <div data-terminal-drawer="" style={{ height: `${size()}%` }} class="flex min-h-0 shrink-0 flex-col overflow-hidden bg-[var(--surface-terminal)]">
        <div role="tablist" aria-label="Terminals" class="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border bg-card px-2 py-1">
          <For each={drawer.terminals()} keyed={(t) => t.id}>
            {(term) => (
              <div class="flex shrink-0 items-center">
                <button
                  type="button"
                  role="tab"
                  data-terminal-tab={term().id}
                  aria-selected={drawer.activeId() === term().id ? "true" : "false"}
                  onClick={() => drawer.select(term().id)}
                  class={[
                    "cursor-pointer rounded px-2.5 py-1 font-mono text-[11px] transition-colors",
                    drawer.activeId() === term().id ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground",
                  ].join(" ")}
                >
                  {term().title || term().id.slice(0, 8)}
                </button>
                <button
                  type="button"
                  title="Close terminal"
                  data-terminal-close={term().id}
                  onClick={() => void drawer.kill(term().id)}
                  class="ml-0.5 cursor-pointer rounded p-1 text-muted-foreground hover:bg-status-error/15 hover:text-status-error"
                >
                  <PhosphorIcon name="x" class="h-3 w-3" />
                </button>
              </div>
            )}
          </For>
          <div class="ml-auto flex shrink-0 items-center gap-1">
            <UiButton size="sm" variant="ghost" onClick={spawn}>
              <PhosphorIcon name="plus" class="h-3.5 w-3.5" /> Tab
            </UiButton>
            <UiButton size="sm" variant="ghost" onClick={() => drawer.hide()}>
              Hide
            </UiButton>
          </div>
        </div>
        <div role="tabpanel" class="flex min-h-0 flex-1 flex-col">
          <Show when={drawer.activeId()} keyed fallback={<EmptyTerminals onSpawn={spawn} />}>
            {(id: string) => (
              <Deferred>
                <TerminalView terminalId={id} />
              </Deferred>
            )}
          </Show>
        </div>
      </div>
    </>
  );

  const fullscreen = () => (
    <>
      <div ref={scrimEl} class="pointer-events-none absolute inset-0 z-20 bg-black/45" />
      <div data-terminal-fullscreen="" class="absolute inset-0 z-30 flex flex-col">
        <SwipeBackView edgeOnly onBack={() => drawer.hide()} onDragProgress={onDragProgress}>
          <div class="flex h-full min-h-0 flex-col bg-background">
            <header class="safe-top-header flex shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-2.5 pb-2">
              <div class="flex min-w-0 items-center gap-2">
                <button
                  type="button"
                  data-terminal-back=""
                  aria-label="Close terminal view"
                  onClick={() => drawer.hide()}
                  class="flex h-9 w-9 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-lg bg-secondary text-foreground active:bg-accent"
                >
                  <PhosphorIcon name="arrow-left" class="h-4 w-4" />
                </button>
                <div class="truncate text-sm font-semibold text-foreground">{drawer.active()?.title || "PTY Terminal"}</div>
              </div>
              <div class="flex shrink-0 items-center gap-1.5">
                <UiButton variant="secondary" size="sm" onClick={spawn} title="Open another shell">
                  <PhosphorIcon name="plus" class="h-3.5 w-3.5" />
                </UiButton>
                <Show when={drawer.activeId()}>
                  {(id) => (
                    <UiButton
                      variant="destructive"
                      size="sm"
                      onClick={async () => {
                        await drawer.kill(id());
                        drawer.hide();
                      }}
                    >
                      Kill
                    </UiButton>
                  )}
                </Show>
              </div>
            </header>
            <Show when={drawer.terminals().length > 1}>
              <div role="tablist" aria-label="Terminals" class="no-scrollbar flex shrink-0 gap-1.5 overflow-x-auto border-b border-border bg-card/60 px-2.5 py-1.5">
                <For each={drawer.terminals()} keyed={(t) => t.id}>
                  {(term) => (
                    <button
                      type="button"
                      role="tab"
                      data-terminal-tab={term().id}
                      aria-selected={drawer.activeId() === term().id ? "true" : "false"}
                      onClick={() => drawer.select(term().id)}
                      class={[
                        "min-h-8 shrink-0 touch-manipulation rounded-full border px-3 font-mono text-xs",
                        drawer.activeId() === term().id ? "border-action/50 bg-action/10 text-foreground" : "border-border text-muted-foreground active:bg-accent",
                      ].join(" ")}
                    >
                      {term().title || term().id.slice(0, 8)}
                    </button>
                  )}
                </For>
              </div>
            </Show>
            <div class="flex min-h-0 flex-1 flex-col">
              <Show when={drawer.activeId()} keyed fallback={<EmptyTerminals onSpawn={spawn} />}>
                {(id: string) => (
              <Deferred>
                <TerminalView terminalId={id} />
              </Deferred>
            )}
              </Show>
            </div>
          </div>
        </SwipeBackView>
      </div>
    </>
  );

  return (
    <div ref={rootEl} data-terminal-layout={bp.isWide() ? "drawer" : "fullscreen"} class="relative flex h-full min-h-0 w-full flex-col overflow-hidden">
      <div
        ref={baseEl}
        aria-hidden={narrowOpen() ? "true" : undefined}
        class={["flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden", narrowOpen() ? "pointer-events-none select-none" : ""].join(" ")}
      >
        {props.children}
      </div>
      <Show when={drawer.isOpen()}>
        <Show when={bp.isWide()} fallback={fullscreen()}>
          {wideDrawer()}
        </Show>
      </Show>
    </div>
  );
}

/** Drop-in for `FeatureSlots.renderTerminal`. */
export const renderTerminalSlot: FeatureSlots["renderTerminal"] = (p) => (
  <Deferred>
    <TerminalView terminalId={p.terminalId} />
  </Deferred>
);
