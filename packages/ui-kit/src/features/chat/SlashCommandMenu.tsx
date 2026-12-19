import { For, Show, createEffect, createSignal, onCleanup, untrack } from "solid-js";
import { LeashLoader } from "../../components/LeashLoader";
import type { AgentCommandInfo } from "../../daemon/generated/protocol";

const CLOSE_FALLBACK_MS = 300;

function scrollOptionIntoView(container: HTMLElement, item: HTMLElement) {
  const containerRect = container.getBoundingClientRect();
  const itemRect = item.getBoundingClientRect();
  if (containerRect.height <= 0) return;
  const padTop = Number.parseFloat(getComputedStyle(container).paddingTop) || 0;
  const padBottom = Number.parseFloat(getComputedStyle(container).paddingBottom) || 0;
  const topBound = containerRect.top + padTop;
  const bottomBound = containerRect.bottom - padBottom;
  if (itemRect.top < topBound) {
    container.scrollTop -= topBound - itemRect.top;
  } else if (itemRect.bottom > bottomBound) {
    container.scrollTop += itemRect.bottom - bottomBound;
  }
}

interface MenuSnapshot {
  commands: AgentCommandInfo[];
  query: string;
  active: number;
  loading: boolean;
  failed: boolean;
}

/**
 * The commands and skills the session's agent advertised, shown above the composer while a
 * `/` token is at the caret. Purely presentational; Composer owns the query and selection.
 */
export function SlashCommandMenu(props: {
  open: boolean;
  commands: AgentCommandInfo[];
  query: string;
  active: number;
  loading?: boolean;
  failed?: boolean;
  /** Matches the composer's wide (`10px`) vs narrow (`28px`) card shape. */
  wide?: boolean;
  onPick: (command: AgentCommandInfo) => void;
  onHover: (index: number) => void;
}) {
  let cardEl: HTMLDivElement | undefined;
  let listEl: HTMLDivElement | undefined;
  let lastPointer: { x: number; y: number } | null = null;
  let openRaf = 0;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;

  const [mounted, setMounted] = createSignal(untrack(() => props.open));
  const [visible, setVisible] = createSignal(false);
  const [snapshot, setSnapshot] = createSignal<MenuSnapshot>(
    untrack(() => ({
      commands: props.commands,
      query: props.query,
      active: props.active,
      loading: Boolean(props.loading),
      failed: Boolean(props.failed),
    })),
  );

  function cancelPending() {
    if (openRaf) {
      cancelAnimationFrame(openRaf);
      openRaf = 0;
    }
    if (closeTimer !== undefined) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
  }

  onCleanup(cancelPending);

  // Keep the last open content frozen while sliding down so closing doesn't flash or resize.
  createEffect(
    () =>
      props.open
        ? ({
            commands: props.commands,
            query: props.query,
            active: props.active,
            loading: Boolean(props.loading),
            failed: Boolean(props.failed),
          } satisfies MenuSnapshot)
        : null,
    (next) => {
      if (next) setSnapshot(next);
    },
  );

  createEffect(
    () => props.open,
    (open) => {
      cancelPending();
      if (open) {
        setMounted(true);
        openRaf = requestAnimationFrame(() => {
          openRaf = 0;
          // Flush initial closed transform before flipping to open so the CSS transition always runs.
          void cardEl?.offsetHeight;
          if (props.open) setVisible(true);
        });
      } else if (untrack(mounted)) {
        if (!untrack(visible)) {
          setMounted(false);
          return;
        }
        setVisible(false);
        const reduced =
          typeof window !== "undefined" &&
          window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        if (reduced) {
          setMounted(false);
        } else {
          closeTimer = setTimeout(() => {
            closeTimer = undefined;
            if (!props.open) setMounted(false);
          }, CLOSE_FALLBACK_MS);
        }
      }
    },
  );

  createEffect(
    () => [props.open, props.active, props.commands.length] as const,
    ([open, active, len]) => {
      if (!open || len === 0) return;
      queueMicrotask(() => {
        if (!listEl) return;
        const item = listEl.querySelector<HTMLElement>(`#slash-command-${active}`);
        if (item) scrollOptionIntoView(listEl, item);
      });
    },
  );

  function onItemMouseMove(e: MouseEvent, idx: number) {
    if (!props.open) return;
    if (lastPointer && lastPointer.x === e.clientX && lastPointer.y === e.clientY) return;
    lastPointer = { x: e.clientX, y: e.clientY };
    if (props.active !== idx) props.onHover(idx);
  }

  function onTransitionEnd(e: TransitionEvent) {
    if (e.target !== cardEl || e.propertyName !== "transform") return;
    if (!props.open) {
      cancelPending();
      setMounted(false);
    }
  }

  const displayed = () => (props.open ? props : snapshot());

  return (
    <Show when={mounted()}>
      <div
        data-slash-commands-stack=""
        class={[
          "pointer-events-none absolute -left-2.5 -right-2.5 z-10 overflow-hidden px-2.5 pt-6",
          props.wide ? "bottom-[calc(100%-12px)]" : "bottom-[calc(100%-30px)]",
        ].join(" ")}
      >
        <div
          ref={cardEl}
          data-slash-commands={props.open ? "" : undefined}
          data-slash-commands-closing={props.open ? undefined : ""}
          data-state={visible() ? "open" : "closed"}
          aria-hidden={props.open ? undefined : "true"}
          onTransitionEnd={onTransitionEnd}
          class={[
            "slash-card-surface overflow-hidden border border-b-0 border-border bg-popover shadow-2xl",
            props.open ? "pointer-events-auto" : "pointer-events-none",
            props.wide ? "rounded-t-[10px] pb-[12px]" : "rounded-t-[28px] pb-[30px]",
          ].join(" ")}
        >
          <div
            ref={listEl}
            id={props.open ? "slash-command-menu" : undefined}
            role="listbox"
            aria-label="Agent commands"
            class={[
              "max-h-64 overflow-y-auto overscroll-contain pointer-coarse:max-h-[45vh]",
              props.wide ? "p-1" : "p-2",
            ].join(" ")}
          >
            <Show
              when={displayed().commands.length > 0}
              fallback={
                <div class="px-3 py-3 text-center text-xs text-muted-foreground">
                  {displayed().loading
                    ? (
                      <span class="inline-flex items-center justify-center gap-2">
                        <LeashLoader class="h-5 w-5" />
                        Loading commands…
                      </span>
                    )
                    : displayed().failed
                      ? "Couldn't load the agent's commands."
                      : displayed().query
                        ? `No commands match "/${displayed().query}".`
                        : "This agent hasn't announced any commands yet."}
                </div>
              }
            >
              <For each={displayed().commands}>
                {(command, index) => (
                  <button
                    type="button"
                    role="option"
                    id={props.open ? `slash-command-${index()}` : undefined}
                    data-slash-command={props.open ? command.name : undefined}
                    aria-selected={displayed().active === index() ? "true" : "false"}
                    tabindex={props.open ? undefined : -1}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseMove={(e) => onItemMouseMove(e, index())}
                    onClick={() => props.open && props.onPick(command)}
                    class={[
                      "flex w-full cursor-pointer touch-manipulation items-start gap-2 py-2 text-left transition-colors pointer-coarse:py-3",
                      props.wide ? "rounded-[6px] px-2.5" : "rounded-[20px] px-3",
                      displayed().active === index()
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:bg-muted/70",
                    ].join(" ")}
                  >
                    <span class="min-w-0 flex-1">
                      <span class="flex min-w-0 items-baseline gap-1.5">
                        <span class="shrink-0 font-mono text-xs font-semibold text-foreground">
                          /{command.name}
                        </span>
                        <Show when={command.kind === "skill"}>
                          <span class="shrink-0 rounded border border-sky-500/30 bg-sky-500/10 px-1 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-sky-300">
                            skill
                          </span>
                        </Show>
                        <span
                          class={[
                            "truncate text-[11px]",
                            displayed().active === index() ? "text-foreground/80" : "text-muted-foreground",
                          ].join(" ")}
                        >
                          {command.description}
                        </span>
                      </span>
                      <Show when={command.input_hint}>
                        {(hint) => (
                          <span class="mt-0.5 block truncate font-mono text-[10px] text-muted-foreground/70">
                            {hint()}
                          </span>
                        )}
                      </Show>
                    </span>
                  </button>
                )}
              </For>
            </Show>
          </div>
          <div class="hidden items-center justify-between border-t border-border bg-popover px-3 py-1.5 text-[10px] text-muted-foreground pointer-fine:flex">
            <span>↑↓ navigate · ↵ insert · esc close</span>
            <span>{displayed().commands.length} commands</span>
          </div>
        </div>
      </div>
    </Show>
  );
}
