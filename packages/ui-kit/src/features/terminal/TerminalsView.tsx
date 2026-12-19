import { For, Show, createEffect, createMemo, createSignal, onSettled } from "solid-js";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { EmptyState, ListHeader, ListSkeleton } from "../../components/panes";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { SplitView } from "../../components/SplitView";
import { useDaemon } from "../../daemon/context";
import type { TerminalSummary } from "../../daemon/generated/protocol";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { folderName, formatRelativeTime } from "../../lib/format";
import { useTerminalController } from "./controller";
import { TerminalView } from "./TerminalView";

export function terminalLabel(t: Pick<TerminalSummary, "id" | "title">): string {
  return t.title || t.id.slice(0, 8);
}

/** Matches a terminal's title, cwd, id, or linked session title. */
export function filterTerminals(
  terminals: TerminalSummary[],
  query: string,
  sessionTitles?: Map<string, string>,
): TerminalSummary[] {
  const q = query.trim().toLowerCase();
  if (!q) return terminals;
  const has = (v: string | null | undefined) => (v ?? "").toLowerCase().includes(q);
  return terminals.filter(
    (t) => has(t.title) || has(t.cwd) || has(t.id) || (t.session_id ? has(sessionTitles?.get(t.session_id)) : false),
  );
}

function TerminalListRow(props: {
  terminal: TerminalSummary;
  sessionTitle?: string;
  selected: boolean;
  onSelect: () => void;
  onKill: () => void;
}) {
  const title = () => terminalLabel(props.terminal);
  return (
    <div
      data-terminal-row={props.terminal.id}
      data-terminal-running={props.terminal.running ? "true" : "false"}
      aria-current={props.selected ? "true" : undefined}
      class={[
        "flex items-stretch overflow-hidden rounded-xl border bg-card transition-colors",
        props.selected ? "border-ring bg-accent" : "border-border/80",
      ].join(" ")}
    >
      <button
        type="button"
        data-terminal-id={props.terminal.id}
        onClick={() => props.onSelect()}
        class="min-w-0 flex-1 cursor-pointer touch-manipulation p-2.5 text-left transition-colors hover:bg-muted/60 active:bg-accent pointer-coarse:p-3.5"
      >
        <div class="flex items-start justify-between gap-2">
          <div class="flex min-w-0 items-center gap-2">
            <span
              class={[
                "h-2 w-2 shrink-0 rounded-full",
                props.terminal.running ? "bg-status-running" : "bg-muted-foreground/50",
              ].join(" ")}
            />
            <span class="truncate font-mono text-sm font-semibold text-foreground pointer-fine:text-xs">{title()}</span>
          </div>
          <span class="shrink-0 text-[11px] text-muted-foreground">
            {formatRelativeTime(props.terminal.created_at_ms)}
          </span>
        </div>
        <div class="mt-1 truncate font-mono text-[11px] text-muted-foreground">{props.terminal.cwd}</div>
        <div class="mt-2 flex flex-wrap items-center gap-1.5">
          <Badge variant={props.terminal.running ? "success" : "secondary"}>
            {props.terminal.running
              ? "running"
              : props.terminal.exit_code !== null && props.terminal.exit_code !== undefined
                ? `exited (${props.terminal.exit_code})`
                : "exited"}
          </Badge>
          <Show when={props.sessionTitle}>
            {(label) => (
              <Badge variant="info" class="max-w-full truncate">
                {label()}
              </Badge>
            )}
          </Show>
        </div>
      </button>
      <button
        type="button"
        data-terminal-close={props.terminal.id}
        aria-label={`Close terminal ${title()}`}
        title="Close terminal"
        onClick={() => props.onKill()}
        class="flex w-10 shrink-0 cursor-pointer touch-manipulation items-center justify-center border-l border-border/60 text-muted-foreground transition-colors hover:bg-status-error/12 hover:text-status-error active:bg-status-error/20 active:text-status-error pointer-coarse:w-11"
      >
        <PhosphorIcon name="trash" class="h-4 w-4" />
      </button>
    </div>
  );
}

export function TerminalList(props: { spawning: boolean; onSpawn: () => void }) {
  const daemon = useDaemon();
  const terminals = useTerminalController();
  const [query, setQuery] = createSignal("");

  const sessionTitles = createMemo(() => {
    const map = new Map<string, string>();
    for (const s of daemon.state.sessions) {
      map.set(s.id, s.title || folderName(s.cwd));
    }
    return map;
  });

  const visible = createMemo(() => filterTerminals(terminals.terminals(), query(), sessionTitles()));

  return (
    <div data-terminal-list="" class="flex min-h-0 min-w-0 flex-1 flex-col">
      <ListHeader
        title="Terminals"
        count={terminals.terminals().length}
        actions={
          <UiButton
            variant="default"
            size="sm"
            disabled={props.spawning}
            onClick={() => props.onSpawn()}
          >
            <PhosphorIcon name="plus" class="h-3.5 w-3.5" /> Shell
          </UiButton>
        }
      >
        <input
          type="search"
          aria-label="Filter terminals"
          value={query()}
          onInput={(e) => setQuery(e.currentTarget.value)}
          placeholder="Filter by title or path…"
          autocapitalize="off"
          autocorrect="off"
          spellcheck={false}
          class={`${INPUT_CLS} mt-2`}
        />
      </ListHeader>
      <div class="scroll-touch min-h-0 flex-1 space-y-2 overflow-x-hidden overflow-y-auto px-3 py-3">
        <For
          each={visible()}
          keyed={(t) => t.id}
          fallback={
            <Show when={daemon.state.loaded} fallback={<ListSkeleton label="Loading terminals" />}>
              <EmptyState>
                <Show when={terminals.terminals().length > 0} fallback="No terminals running yet.">
                  No terminals match the filter.
                </Show>
              </EmptyState>
            </Show>
          }
        >
          {(t) => (
            <TerminalListRow
              terminal={t()}
              sessionTitle={t().session_id ? sessionTitles().get(t().session_id!) : undefined}
              selected={terminals.selectedId() === t().id}
              onSelect={() => terminals.select(t().id, { replace: terminals.selectedId() !== null })}
              onKill={() => void terminals.kill(t().id)}
            />
          )}
        </For>
      </div>
    </div>
  );
}

function TerminalDetail(props: {
  terminalId: string;
  onBack?: () => void;
  spawning: boolean;
  onSpawn: () => void;
}) {
  const daemon = useDaemon();
  const terminals = useTerminalController();
  const bp = useBreakpoint();
  const summary = createMemo(() => terminals.terminals().find((t) => t.id === props.terminalId) ?? null);

  function handleTitleChange(title: string) {
    if (!title) return;
    daemon.update((d) => {
      const existing = d.terminals.find((t) => t.id === props.terminalId);
      if (existing && existing.title !== title) existing.title = title;
    });
  }

  return (
    <div data-terminal-detail={props.terminalId} class="flex h-full min-h-0 flex-1 flex-col bg-[var(--surface-terminal)]">
      <Show when={!bp.isWide()}>
        <header class="safe-top-header flex shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-2.5 pb-2">
          <div class="flex min-w-0 items-center gap-2">
            <Show when={props.onBack}>
              <button
                type="button"
                data-terminal-back=""
                aria-label="Back to terminals"
                onClick={() => props.onBack?.()}
                class="flex h-9 w-9 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-lg bg-secondary text-foreground active:bg-accent"
              >
                <PhosphorIcon name="arrow-left" class="h-4 w-4" />
              </button>
            </Show>
            <div class="min-w-0">
              <div class="truncate font-mono text-sm font-semibold text-foreground">
                {summary() ? terminalLabel(summary()!) : props.terminalId.slice(0, 8)}
              </div>
              <Show when={summary()?.cwd}>
                {(cwd) => <div class="truncate font-mono text-[11px] text-muted-foreground">{cwd()}</div>}
              </Show>
            </div>
          </div>
          <div class="flex shrink-0 items-center gap-1.5">
            <UiButton
              variant="secondary"
              size="sm"
              disabled={props.spawning}
              onClick={() => props.onSpawn()}
              title="Open another shell"
            >
              <PhosphorIcon name="plus" class="h-3.5 w-3.5" />
            </UiButton>
            <UiButton
              variant="destructive"
              size="sm"
              onClick={async () => {
                await terminals.kill(props.terminalId);
                props.onBack?.();
              }}
            >
              Kill
            </UiButton>
          </div>
        </header>
      </Show>
      <div class="flex min-h-0 flex-1 flex-col">
        <TerminalView terminalId={props.terminalId} onTitleChange={handleTitleChange} />
      </div>
    </div>
  );
}

/** `#/terminals` and `#/terminals/{id}`: standalone PTY shells and attached multiplexers. */
export function TerminalsView() {
  const daemon = useDaemon();
  const bp = useBreakpoint();
  const terminals = useTerminalController();
  const [spawning, setSpawning] = createSignal(false);

  onSettled(() => terminals.syncHash());

  const firstId = createMemo(() => terminals.terminals()[0]?.id ?? null);

  // Auto-select the first terminal on wide screens, and clear stale selections once loaded.
  createEffect(
    () => ({
      wide: bp.isWide(),
      loaded: daemon.state.loaded,
      selected: terminals.selectedId(),
      list: terminals.terminals(),
      first: firstId(),
    }),
    ({ wide, loaded, selected, list, first }) => {
      if (selected && loaded && !list.some((t) => t.id === selected)) {
        terminals.select(wide ? first : null, { replace: true });
        return;
      }
      if (wide && !selected && first) {
        terminals.select(first, { replace: true });
      }
    },
  );

  async function spawn() {
    if (spawning()) return;
    setSpawning(true);
    try {
      await terminals.spawn();
    } finally {
      setSpawning(false);
    }
  }

  return (
    <div data-view-root="terminals" class="flex h-full min-h-0 flex-col">
      <SplitView
        railId="terminals"
        list={<TerminalList spawning={spawning()} onSpawn={spawn} />}
        hasDetail={terminals.active() !== null}
        onBack={() => terminals.back()}
        listWidth="w-80 xl:w-96"
        empty={
          <div data-terminal-empty="" class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <h2 class="text-base font-semibold">Terminals</h2>
            <p class="max-w-md text-xs text-muted-foreground">
              Open interactive PTY shells on the active host or inspect terminals launched from repos, PTY agents, and multiplexers.
            </p>
            <UiButton disabled={spawning()} onClick={() => void spawn()}>
              <PhosphorIcon name="plus" class="h-3.5 w-3.5" /> New shell
            </UiButton>
          </div>
        }
        detail={
          <Show when={terminals.active()?.id ?? null} keyed>
            {(id: string) => (
              <TerminalDetail
                terminalId={id}
                onBack={bp.isWide() ? undefined : () => terminals.back()}
                spawning={spawning()}
                onSpawn={() => void spawn()}
              />
            )}
          </Show>
        }
      />
    </div>
  );
}
