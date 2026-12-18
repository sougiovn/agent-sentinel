import { For, Show, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import type { SessionTodo, SessionTodos, TodoStatus } from "../../daemon/generated/protocol";

const HIDE_AFTER_MS = 5_000;
const CLOSE_FALLBACK_MS = 300;
const COLLAPSE_FALLBACK_MS = 320;

function StatusMark(props: { status: TodoStatus }) {
  switch (props.status) {
    case "completed":
      return <PhosphorIcon name="check" class="h-3.5 w-3.5 text-status-running" />;
    case "in_progress":
      return <span class="h-2 w-2 shrink-0 animate-pulse rounded-full bg-action" />;
    case "failed":
      return <PhosphorIcon name="x" class="h-3.5 w-3.5 text-status-error" />;
    case "skipped":
    case "cancelled":
      return <PhosphorIcon name="x" class="h-3.5 w-3.5 text-muted-foreground" />;
    default:
      return <span class="h-2 w-2 shrink-0 rounded-full border border-muted-foreground" />;
  }
}

function statusTextClass(status: TodoStatus): string {
  switch (status) {
    case "completed":
    case "skipped":
    case "cancelled":
      return "text-muted-foreground line-through";
    case "in_progress":
      return "font-medium text-foreground";
    case "failed":
      return "text-status-error";
    default:
      return "text-foreground/90";
  }
}

function statusLabel(status: TodoStatus): string | null {
  if (status === "skipped" || status === "failed" || status === "cancelled") return status;
  return null;
}

function TodoRow(props: { item: SessionTodo; active: boolean }) {
  return (
    <li
      data-todo-item={props.active ? "" : undefined}
      data-todo-status={props.item.status}
      class="flex items-start gap-2 px-1 py-0.5 text-xs"
    >
      <span class="mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center">
        <StatusMark status={props.item.status} />
      </span>
      <span class={`min-w-0 flex-1 break-words ${statusTextClass(props.item.status)}`}>{props.item.title}</span>
      <Show when={statusLabel(props.item.status)}>
        {(label) => (
          <span class="shrink-0 font-mono text-[10px] uppercase tracking-wide text-muted-foreground">{label()}</span>
        )}
      </Show>
    </li>
  );
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

/**
 * The agent-owned task list, rendered as a stacked card tucked behind the composer. Slides up in
 * collapsed state when the agent creates tasks, expands smoothly upward to show the full list,
 * and slides back down five seconds after completion.
 */
export function TodoStrip(props: { todos: SessionTodos | null; wide?: boolean }) {
  let cardEl: HTMLDivElement | undefined;
  let expandEl: HTMLDivElement | undefined;
  let openRaf = 0;
  let expandRaf = 0;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let collapseTimer: ReturnType<typeof setTimeout> | undefined;

  const [open, setOpen] = createSignal(false);
  const [listMounted, setListMounted] = createSignal(false);
  const [listExpanded, setListExpanded] = createSignal(false);
  const [now, setNow] = createSignal(Date.now());

  const visible = createMemo(() => {
    const todos = props.todos;
    if (!todos || todos.items.length === 0) return false;
    if (!todos.finished || todos.completed_at_ms == null) return true;
    return now() < todos.completed_at_ms + HIDE_AFTER_MS;
  });

  const [mounted, setMounted] = createSignal(untrack(visible));
  const [shown, setShown] = createSignal(false);
  const [snapshot, setSnapshot] = createSignal<SessionTodos | null>(untrack(() => props.todos));

  function cancelCardTimers() {
    if (openRaf) {
      cancelAnimationFrame(openRaf);
      openRaf = 0;
    }
    if (closeTimer !== undefined) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
  }

  function cancelExpandTimers() {
    if (expandRaf) {
      cancelAnimationFrame(expandRaf);
      expandRaf = 0;
    }
    if (collapseTimer !== undefined) {
      clearTimeout(collapseTimer);
      collapseTimer = undefined;
    }
  }

  onCleanup(() => {
    cancelCardTimers();
    cancelExpandTimers();
  });

  createEffect(
    () => props.todos,
    (todos) => {
      if (!todos || !todos.finished || todos.completed_at_ms == null) return;
      const delay = todos.completed_at_ms + HIDE_AFTER_MS - Date.now();
      if (delay <= 0) return;
      const timer = setTimeout(() => setNow(Date.now()), delay + 25);
      onCleanup(() => clearTimeout(timer));
    },
  );

  // Keep the latest visible task snapshot frozen while sliding down behind the composer.
  createEffect(
    () => (visible() ? props.todos : null),
    (next) => {
      if (next) setSnapshot(next);
    },
  );

  createEffect(visible, (isVisible) => {
    cancelCardTimers();
    if (isVisible) {
      setMounted(true);
      openRaf = requestAnimationFrame(() => {
        openRaf = 0;
        void cardEl?.offsetHeight;
        if (untrack(visible)) setShown(true);
      });
    } else if (untrack(mounted)) {
      setOpen(false);
      if (!untrack(shown) || prefersReducedMotion()) {
        setShown(false);
        setMounted(false);
        return;
      }
      setShown(false);
      closeTimer = setTimeout(() => {
        closeTimer = undefined;
        if (!untrack(visible)) setMounted(false);
      }, CLOSE_FALLBACK_MS);
    }
  });

  createEffect(open, (isOpen) => {
    cancelExpandTimers();
    if (isOpen) {
      setListMounted(true);
      if (prefersReducedMotion()) {
        setListExpanded(true);
        return;
      }
      expandRaf = requestAnimationFrame(() => {
        expandRaf = 0;
        void expandEl?.offsetHeight;
        if (untrack(open)) setListExpanded(true);
      });
    } else if (untrack(listMounted)) {
      if (!untrack(listExpanded) || prefersReducedMotion()) {
        setListExpanded(false);
        setListMounted(false);
        return;
      }
      setListExpanded(false);
      collapseTimer = setTimeout(() => {
        collapseTimer = undefined;
        if (!untrack(open)) setListMounted(false);
      }, COLLAPSE_FALLBACK_MS);
    }
  });

  const displayed = createMemo(() => (visible() ? props.todos : snapshot()));
  const progress = createMemo(() => {
    const todos = displayed();
    if (!todos || todos.total === 0) return 0;
    return Math.round((todos.completed / todos.total) * 100);
  });

  function onCardTransitionEnd(e: TransitionEvent) {
    if (e.target !== cardEl || e.propertyName !== "transform") return;
    if (!visible()) {
      cancelCardTimers();
      setMounted(false);
    }
  }

  function onExpandTransitionEnd(e: TransitionEvent) {
    if (e.target !== expandEl || e.propertyName !== "grid-template-rows") return;
    if (!open()) {
      cancelExpandTimers();
      setListMounted(false);
    }
  }

  return (
    <Show when={mounted() ? displayed() : null}>
      {(todos) => (
        <div
          data-todo-stack=""
          class={[
            "pointer-events-none relative z-10 -mx-2.5 overflow-hidden px-2.5 pt-4",
            props.wide ? "-mb-[12px]" : "-mb-[30px]",
          ].join(" ")}
        >
          <div
            ref={cardEl}
            data-todo-strip={visible() ? "" : undefined}
            data-todo-strip-closing={visible() ? undefined : ""}
            data-state={shown() ? "open" : "closed"}
            aria-hidden={visible() ? undefined : "true"}
            onTransitionEnd={onCardTransitionEnd}
            class={[
              "slash-card-surface overflow-hidden border border-b-0 border-border bg-popover shadow-lg",
              visible() ? "pointer-events-auto" : "pointer-events-none",
              props.wide ? "rounded-t-[10px] pb-[12px]" : "rounded-t-[28px] pb-[30px]",
            ].join(" ")}
          >
            <div class={props.wide ? "px-2.5 py-1.5" : "px-3.5 py-2"}>
              <button
                type="button"
                data-todo-toggle=""
                aria-expanded={open() ? "true" : "false"}
                class="flex w-full cursor-pointer touch-manipulation items-center gap-2 py-0.5 text-left"
                onClick={() => visible() && setOpen((value) => !value)}
              >
                <span class="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-secondary text-status-running">
                  <PhosphorIcon name={todos().finished ? "seal-check" : "list"} class="h-3.5 w-3.5" />
                </span>
                <span class="min-w-0 flex-1">
                  <span class="flex min-w-0 flex-wrap items-center gap-2">
                    <span class="text-xs font-semibold text-foreground">
                      {todos().finished
                        ? todos().completed === todos().total
                          ? "All tasks done"
                          : "Tasks finished"
                        : "Tasks"}
                    </span>
                    <span data-todo-progress="" class="font-mono text-[11px] text-muted-foreground">
                      {todos().completed}/{todos().total}
                    </span>
                    <span class="h-1.5 min-w-16 flex-1 overflow-hidden rounded-full bg-secondary" aria-hidden="true">
                      <span
                        class="block h-full rounded-full bg-status-running transition-[width]"
                        style={{ width: `${progress()}%` }}
                      />
                    </span>
                  </span>
                  <Show when={!todos().finished && todos().current}>
                    {(current) => (
                      <span class="mt-0.5 block truncate text-[11px] text-muted-foreground">Now: {current()}</span>
                    )}
                  </Show>
                  <Show when={todos().finished}>
                    <span class="mt-0.5 block text-[11px] text-status-running">
                      {todos().completed === todos().total
                        ? "Everything the agent planned is done."
                        : "The agent finished with steps left over."}
                    </span>
                  </Show>
                </span>
                <PhosphorIcon
                  name="caret-down"
                  class={[
                    "h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-200",
                    open() ? "" : "rotate-180",
                  ].join(" ")}
                />
              </button>

              <Show when={listMounted()}>
                <div
                  ref={expandEl}
                  data-todo-expand=""
                  data-expanded={listExpanded() ? "true" : "false"}
                  onTransitionEnd={onExpandTransitionEnd}
                  class="stacked-card-expand"
                >
                  <div class="min-h-0 overflow-hidden">
                    <ul
                      data-todo-list=""
                      class="mt-1.5 max-h-52 space-y-0.5 overflow-y-auto overscroll-contain border-t border-border/60 pt-1.5 pb-1"
                    >
                      <For each={todos().items}>{(item) => <TodoRow item={item} active={open()} />}</For>
                    </ul>
                  </div>
                </div>
              </Show>
            </div>
          </div>
        </div>
      )}
    </Show>
  );
}
