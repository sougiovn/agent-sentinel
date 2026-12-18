import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import type { SessionTodo, SessionTodos, TodoStatus } from "../../daemon/generated/protocol";

const HIDE_AFTER_MS = 5_000;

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

function TodoRow(props: { item: SessionTodo }) {
  return (
    <li data-todo-item data-todo-status={props.item.status} class="flex items-start gap-2 px-1 py-0.5 text-xs">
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

/**
 * The agent-owned task list above the composer. The daemon has already normalized the agent's
 * tool into `SessionTodos`; this only renders it and keeps a finished list on screen for five
 * seconds so the completion is visible.
 */
export function TodoStrip(props: { todos: SessionTodos | null }) {
  const [open, setOpen] = createSignal(false);
  const [now, setNow] = createSignal(Date.now());

  const visible = createMemo(() => {
    const todos = props.todos;
    if (!todos || todos.items.length === 0) return false;
    if (!todos.finished || todos.completed_at_ms == null) return true;
    return now() < todos.completed_at_ms + HIDE_AFTER_MS;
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

  const progress = createMemo(() => {
    const todos = props.todos;
    if (!todos || todos.total === 0) return 0;
    return Math.round((todos.completed / todos.total) * 100);
  });

  return (
    <Show when={visible() ? props.todos : null}>
      {(todos) => (
        <div data-todo-strip class="shrink-0 border-t border-border bg-background/95 px-3 py-2">
          <div class="mx-auto w-full max-w-4xl">
            <button
              type="button"
              data-todo-toggle
              aria-expanded={open() ? "true" : "false"}
              class="flex w-full cursor-pointer touch-manipulation items-start gap-2 rounded-lg px-1 py-1 text-left transition-colors hover:bg-accent/40 active:bg-accent/60"
              onClick={() => setOpen((value) => !value)}
            >
              <span class="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-secondary text-status-running">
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
                  <span data-todo-progress class="font-mono text-[11px] text-muted-foreground">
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
                name={open() ? "caret-down" : "caret-right"}
                class="mt-1 h-3.5 w-3.5 shrink-0 text-muted-foreground"
              />
            </button>

            <Show when={open()}>
              <ul data-todo-list class="mt-1 max-h-48 space-y-0.5 overflow-y-auto border-t border-border/60 pt-1.5">
                <For each={todos().items}>{(item) => <TodoRow item={item} />}</For>
              </ul>
            </Show>
          </div>
        </div>
      )}
    </Show>
  );
}
