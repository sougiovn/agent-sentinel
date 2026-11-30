import { Show, createSignal, onCleanup, type Accessor } from "solid-js";
import type { JSX } from "@solidjs/web";
import { parseDeepLink, type DeepLink } from "../../app/deep-link";
import { useNavigation } from "../../app/navigation";
import { Badge } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import { folderName, repoGroupFromPrId, sessionStatusLabel, sessionStatusVariant, statusDotClass } from "../../lib/format";

// Pieces the PR, ticket, routine and repo views share.

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function itemHash(viewId: string, id: string | null): string {
  return id ? `#/${viewId}/${encodeURIComponent(id)}` : `#/${viewId}`;
}

export const prHash = (prId: string) => itemHash("prs", prId);
export const ticketHash = (key: string) => itemHash("tickets", key);

/** `#/{viewId}/{id}` → id; ids with unencoded slashes (PR ids, paths) come back joined. */
export function itemIdFromLink(link: DeepLink | null, viewId: string): string | null | undefined {
  if (link?.kind !== "view" || link.view !== viewId) return undefined;
  return link.rest.length > 0 ? link.rest.join("/") : null;
}

export interface RouteSelection {
  selected: Accessor<string | null>;
  /**
   * Opens an item (or the list with `null`) and switches to the view. Opening one from the list
   * adds a history entry so the system back gesture closes it; `replace` skips that.
   */
  select(id: string | null, options?: { replace?: boolean }): void;
  /** Back to the list: pops the history entry `select` added, if it did. */
  back(): void;
  /** Writes the current selection into the URL, e.g. after the view's tab was tapped. */
  syncHash(): void;
}

/**
 * The selected item of a list/detail view, kept in the URL as `#/{viewId}/{id}`. It lives in the
 * shell view's factory, so it survives switching tabs and links reach it while the view is closed.
 */
export function createRouteSelection(viewId: string): RouteSelection {
  const nav = useNavigation();
  const hasWindow = typeof window !== "undefined";
  const mark = `sentinel-${viewId}`;
  // Writes commit on the next flush, so reads in the same tick go through this copy.
  let current = (hasWindow ? itemIdFromLink(parseDeepLink(window.location.hash), viewId) : null) ?? null;
  const [selected, setSelected] = createSignal<string | null>(current);

  const set = (id: string | null) => {
    current = id;
    setSelected(id);
  };

  const write = (id: string | null, push: boolean) => {
    if (!hasWindow) return;
    try {
      const hash = itemHash(viewId, id);
      if (push) window.history.pushState({ sentinelNav: mark }, "", hash);
      else window.history.replaceState(window.history.state, "", hash);
    } catch {
      // history can be unavailable in restricted contexts
    }
  };

  onCleanup(
    nav.onDeepLink((link) => {
      const id = itemIdFromLink(link, viewId);
      if (id === undefined) return false;
      set(id);
      // navigate() writes `#/{viewId}`; the item goes back on top.
      nav.navigate(viewId);
      write(id, false);
      return true;
    }),
  );

  if (hasWindow) {
    // Going back over an entry `select` pushed: the URL is the source of truth.
    const onPop = () => {
      const id = itemIdFromLink(parseDeepLink(window.location.hash), viewId);
      if (id !== undefined && id !== current) set(id);
    };
    window.addEventListener("popstate", onPop);
    onCleanup(() => window.removeEventListener("popstate", onPop));
  }

  return {
    selected,
    select(id, options = {}) {
      const prev = current;
      set(id);
      if (nav.view() !== viewId) nav.navigate(viewId);
      write(id, Boolean(id && !prev && !options.replace));
    },
    back() {
      let state: { sentinelNav?: string } | null = null;
      try {
        state = window.history.state as { sentinelNav?: string } | null;
      } catch {
        // see write()
      }
      if (current && state?.sentinelNav === mark) {
        window.history.back();
        return;
      }
      set(null);
      write(null, false);
    },
    syncHash: () => write(current, false),
  };
}

const NOTICE_TONES = {
  info: "border-sky-500/30 bg-sky-500/10 text-sky-300",
  success: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
  warning: "border-amber-500/30 bg-amber-500/10 text-amber-300",
  error: "border-red-500/30 bg-red-500/10 text-red-300",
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
    <header class="safe-top-header shrink-0 border-b border-border bg-card px-3.5 pb-3 pointer-fine:px-3 pointer-fine:pb-2.5">
      <div class="flex items-center justify-between gap-2">
        <div class="flex min-w-0 flex-wrap items-center gap-2">
          <h1 class="text-lg font-bold tracking-tight text-foreground pointer-fine:text-sm">{props.title}</h1>
          <Show when={props.count !== undefined}>
            <span class="font-mono text-[11px] text-muted-foreground">{props.count}</span>
          </Show>
          {props.badges}
        </div>
        <div class="flex shrink-0 items-center gap-1.5">{props.actions}</div>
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
            ←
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

const CHIP_CLS =
  "inline-flex max-w-full min-h-6 cursor-pointer touch-manipulation items-center gap-1.5 truncate rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors pointer-coarse:min-h-8";

/** Opens a session's chat (`#/session/{id}`), with its title and status when the session is known. */
export function SessionChip(props: { sessionId: string; label?: string }) {
  const daemon = useDaemon();
  const nav = useNavigation();
  const session = () => daemon.state.sessions.find((s) => s.id === props.sessionId) ?? null;
  return (
    <button
      type="button"
      data-session-link={props.sessionId}
      onClick={() => nav.select({ kind: "session", id: props.sessionId })}
      class={`${CHIP_CLS} border-border bg-secondary text-foreground hover:bg-accent active:bg-accent`}
      title={`Open session ${props.sessionId}`}
    >
      <span class={`h-2 w-2 shrink-0 rounded-full ${statusDotClass(session()?.status)}`} />
      <span class="truncate">
        {props.label ?? (session()?.title || (session() ? folderName(session()!.cwd) : props.sessionId.slice(0, 12)))}
      </span>
      <Show when={session()}>
        {(s) => <Badge variant={sessionStatusVariant(s().status)}>{sessionStatusLabel(s().status)}</Badge>}
      </Show>
      <span aria-hidden="true">→</span>
    </button>
  );
}

export function PrChip(props: { prId: string }) {
  const nav = useNavigation();
  return (
    <button
      type="button"
      data-pr-link={props.prId}
      onClick={() => nav.open(prHash(props.prId))}
      class={`${CHIP_CLS} border-sky-500/30 bg-sky-500/10 font-mono text-sky-300 hover:bg-sky-500/20`}
      title={props.prId}
    >
      PR {repoGroupFromPrId(props.prId).number || props.prId}
    </button>
  );
}

export function TicketChip(props: { ticketKey: string }) {
  const nav = useNavigation();
  return (
    <button
      type="button"
      data-ticket-link={props.ticketKey}
      onClick={() => nav.open(ticketHash(props.ticketKey))}
      class={`${CHIP_CLS} border-border bg-secondary font-mono text-foreground hover:bg-accent`}
    >
      {props.ticketKey}
    </button>
  );
}

export const LIST_ROW_CLS =
  "w-full cursor-pointer touch-manipulation rounded-xl border p-2.5 text-left text-xs transition-colors pointer-coarse:p-3.5";

export function listRowState(selected: boolean): string {
  return selected ? "border-ring bg-accent text-foreground" : "border-border/80 bg-card hover:bg-muted/60 active:bg-accent";
}
