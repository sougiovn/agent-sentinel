import { For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { PhosphorIcon } from "./PhosphorIcon";

// Building blocks of the list/detail views (PRs, tickets, routines, repos).

const NOTICE_TONES = {
  info: "border-accent-gold/40 bg-accent-gold-soft/70 text-action",
  success: "border-status-running/30 bg-status-running/10 text-status-running",
  warning: "border-status-waiting/35 bg-status-waiting/10 text-status-waiting",
  error: "border-status-error/30 bg-status-error/10 text-status-error",
} as const;

export type NoticeTone = keyof typeof NOTICE_TONES;

export function Notice(props: { tone: NoticeTone; onDismiss?: () => void; children?: JSX.Element }) {
  return (
    <div
      data-notice={props.tone}
      class={["flex shrink-0 items-center justify-between gap-2 border-b px-3.5 py-1.5 text-xs", NOTICE_TONES[props.tone]].join(" ")}
    >
      <div class="flex min-w-0 flex-wrap items-center gap-2">{props.children}</div>
      <Show when={props.onDismiss}>
        <button type="button" onClick={() => props.onDismiss?.()} class="shrink-0 cursor-pointer underline opacity-80 hover:opacity-100">
          dismiss
        </button>
      </Show>
    </div>
  );
}

/** The list pane's title bar. */
export function ListHeader(props: { title: string; count?: number; badges?: JSX.Element; actions?: JSX.Element; children?: JSX.Element }) {
  return (
    <header class="safe-top-header min-w-0 shrink-0 border-b border-border bg-card px-3.5 pb-3 pointer-fine:px-3 pointer-fine:pb-2.5">
      <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
        <div class="flex min-w-0 flex-wrap items-center gap-2">
          <h1 class="truncate text-lg font-bold tracking-tight text-foreground pointer-fine:text-sm">{props.title}</h1>
          <Show when={props.count !== undefined}>
            <span class="shrink-0 font-mono text-[11px] text-muted-foreground">{props.count}</span>
          </Show>
          {props.badges}
        </div>
        <div class="flex min-w-0 flex-wrap items-center gap-1.5">{props.actions}</div>
      </div>
      {props.children}
    </header>
  );
}

/** The detail pane's title bar; `onBack` is set while the detail is pushed over the list. */
export function DetailHeader(props: {
  onBack?: () => void;
  eyebrow?: JSX.Element;
  title: JSX.Element;
  actions?: JSX.Element;
  children?: JSX.Element;
}) {
  return (
    <header class="safe-top-header shrink-0 space-y-2 border-b border-border bg-card px-3.5 pb-3 pointer-fine:pb-2.5">
      <div class="flex items-center gap-2">
        <Show when={props.onBack}>
          <button
            type="button"
            onClick={() => props.onBack?.()}
            class="flex h-9 w-9 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-lg bg-secondary text-base text-foreground hover:bg-accent active:bg-accent"
            aria-label="Back"
          >
            <PhosphorIcon name="arrow-left" class="h-4 w-4" />
          </button>
        </Show>
        <div class="min-w-0 flex-1">
          <Show when={props.eyebrow}>
            <div class="truncate font-mono text-[11px] text-muted-foreground">{props.eyebrow}</div>
          </Show>
          <div class="text-sm font-semibold break-words text-foreground">{props.title}</div>
        </div>
      </div>
      <Show when={props.actions}>
        <div class="flex flex-wrap items-center gap-1.5">{props.actions}</div>
      </Show>
      {props.children}
    </header>
  );
}

export function EmptyState(props: { children?: JSX.Element }) {
  return (
    <div class="rounded-xl border border-dashed border-border p-6 text-center text-xs text-muted-foreground">{props.children}</div>
  );
}

/** Placeholder rows while the daemon's first snapshot is in flight, so lists don't flash "empty". */
export function ListSkeleton(props: { label: string; rows?: number }) {
  return (
    <div role="status" aria-label={props.label} data-list-skeleton="" class="animate-pulse space-y-2">
      <span class="sr-only">{props.label}…</span>
      <For each={Array.from({ length: props.rows ?? 4 }, (_, i) => i)}>
        {(_, i) => (
          <div class="space-y-2 rounded-xl border border-border/60 bg-card/60 p-2.5 pointer-coarse:p-3.5">
            <div class="h-3 rounded bg-muted" style={{ width: `${70 - ((i() * 13) % 30)}%` }} />
            <div class="h-2.5 w-2/5 rounded bg-muted/70" />
          </div>
        )}
      </For>
    </div>
  );
}

export const LIST_ROW_CLS =
  "w-full min-w-0 cursor-pointer touch-manipulation overflow-hidden rounded-xl border p-2.5 text-left text-xs transition-colors pointer-coarse:p-3.5";

export function listRowState(selected: boolean): string {
  return selected ? "border-ring bg-accent text-foreground" : "border-border/80 bg-card hover:bg-muted/60 active:bg-accent";
}
