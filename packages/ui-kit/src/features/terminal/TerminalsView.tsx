import { For, Show, createEffect, createMemo, createSignal, onSettled } from "solid-js";
import { HostSection } from "../../components/HostSection";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { EmptyState, ListHeader, ListSkeleton } from "../../components/panes";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { SplitView } from "../../components/SplitView";
import { useDaemon } from "../../daemon/context";
import type { TerminalSummary } from "../../daemon/generated/protocol";
import { hostKey, normalizeHostId } from "../../daemon/hosts";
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

export function TerminalList(props: { spawning: boolean; onSpawn: (hostId?: string) => void }) {
  const daemon = useDaemon();
  const terminals = useTerminalController();
  const [query, setQuery] = createSignal("");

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
      <div class="scroll-touch min-h-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto px-3 py-3">
        <For each={daemon.hosts()} keyed={(h) => h.id}>
          {(host) => {
            const hostState = () => daemon.stateFor(host().id);
            const sessionTitles = createMemo(() => {
              const map = new Map<string, string>();
              for (const s of hostState().sessions) map.set(s.id, s.title || folderName(s.cwd));
              return map;
            });
            const visible = createMemo(() => filterTerminals(hostState().terminals, query(), sessionTitles()));
            return (
              <HostSection
                view="terminals"
                host={host()}
                count={visible().length}
                bare={!daemon.hasRemotes()}
                bodyClass="space-y-2"
                action={
                  <Show when={host().isLocal || daemon.hostStore(host().id) !== null}>
                    <button
                      type="button"
                      title={`New shell on ${host().name}`}
                      aria-label={`New shell on ${host().name}`}
                      disabled={props.spawning}
                      onClick={() => props.onSpawn(host().id)}
                      class="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-45"
                    >
                      <PhosphorIcon name="plus" class="h-3 w-3" />
                    </button>
                  </Show>
                }
              >
                <For
                  each={visible()}
                  keyed={(t) => t.id}
                  fallback={
                    <Show
                      when={hostState().loaded}
                      fallback={
                        <ListSkeleton
                          label={daemon.hasRemotes() ? `Loading terminals on ${host().name}` : "Loading terminals"}
                          rows={daemon.hasRemotes() ? 2 : 5}
                        />
                      }
                    >
                      <Show
                        when={!daemon.hasRemotes()}
                        fallback={
                          <div class="px-2 py-2 text-xs text-muted-foreground">
                            {hostState().terminals.length > 0 ? "No terminals match the filter." : "No terminals running."}
                          </div>
                        }
                      >
                        <EmptyState>
                          <Show when={hostState().terminals.length > 0} fallback="No terminals running yet.">
                            No terminals match the filter.
                          </Show>
                        </EmptyState>
                      </Show>
                    </Show>
                  }
                >
                  {(t) => (
                    <TerminalListRow
                      terminal={t()}
                      sessionTitle={t().session_id ? sessionTitles().get(t().session_id!) : undefined}
                      selected={terminals.selectedId() === t().id && terminals.selectedHost() === host().id}
                      onSelect={() =>
                        terminals.select(t().id, {
                          hostId: host().id,
                          replace: terminals.selectedId() !== null,
                        })
                      }
                      onKill={() => void terminals.kill(t().id, host().id)}
                    />
                  )}
                </For>
              </HostSection>
            );
          }}
        </For>
      </div>
    </div>
  );
}

function TerminalDetail(props: {
  terminalId: string;
  hostId: string;
  onBack?: () => void;
  spawning: boolean;
  onSpawn: (hostId?: string) => void;
}) {
  const daemon = useDaemon();
  const terminals = useTerminalController();
  const bp = useBreakpoint();
  const hostId = () => normalizeHostId(props.hostId);
  const summary = createMemo(
    () => terminals.terminals().find((t) => t.id === props.terminalId && t.hostId === hostId()) ?? null,
  );

  function handleTitleChange(title: string) {
    if (!title) return;
    daemon.update((d) => {
      const existing = d.terminals.find((t) => t.id === props.terminalId);
      if (existing && existing.title !== title) existing.title = title;
    }, hostId());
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
              onClick={() => props.onSpawn(hostId())}
              title="Open another shell"
            >
              <PhosphorIcon name="plus" class="h-3.5 w-3.5" />
            </UiButton>
            <UiButton
              variant="destructive"
              size="sm"
              onClick={async () => {
                await terminals.kill(props.terminalId, hostId());
                props.onBack?.();
              }}
            >
              Kill
            </UiButton>
          </div>
        </header>
      </Show>
      <div class="flex min-h-0 flex-1 flex-col">
        <TerminalView terminalId={props.terminalId} hostId={hostId()} onTitleChange={handleTitleChange} />
      </div>
    </div>
  );
}

/** `#/terminals` and `#/terminals/{id}`: standalone PTY shells and attached multiplexers across hosts. */
export function TerminalsView() {
  const daemon = useDaemon();
  const bp = useBreakpoint();
  const terminals = useTerminalController();
  const [spawning, setSpawning] = createSignal(false);

  onSettled(() => terminals.syncHash());

  const firstTarget = createMemo(() => {
    const t = terminals.terminals()[0];
    return t ? { id: t.id, hostId: t.hostId } : null;
  });

  // Auto-select the first terminal on wide screens, and clear stale selections once its host has loaded.
  createEffect(
    () => ({
      wide: bp.isWide(),
      selected: terminals.selectedId(),
      selectedHost: terminals.selectedHost(),
      hostLoaded: daemon.stateFor(terminals.selectedHost()).loaded,
      list: terminals.terminals(),
      first: firstTarget(),
    }),
    ({ wide, selected, selectedHost, hostLoaded, list, first }) => {
      if (selected && hostLoaded && !list.some((t) => t.id === selected && t.hostId === selectedHost)) {
        terminals.select(wide && first ? first.id : null, {
          hostId: wide && first ? first.hostId : undefined,
          replace: true,
        });
        return;
      }
      if (wide && !selected && first) {
        terminals.select(first.id, { hostId: first.hostId, replace: true });
      }
    },
  );

  async function spawn(hostId?: string) {
    if (spawning()) return;
    setSpawning(true);
    try {
      await terminals.spawn({ hostId });
    } finally {
      setSpawning(false);
    }
  }

  const activeComposite = () => {
    const a = terminals.active();
    return a ? hostKey(a.hostId, a.id) : null;
  };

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
              Open interactive PTY shells on your local or remote hosts, or inspect terminals launched from repos, PTY agents, and multiplexers.
            </p>
            <UiButton disabled={spawning()} onClick={() => void spawn()}>
              <PhosphorIcon name="plus" class="h-3.5 w-3.5" /> New shell
            </UiButton>
          </div>
        }
        detail={
          <Show when={activeComposite()} keyed>
            {(composite: string) => {
              const at = composite.indexOf("\0");
              const hid = at < 0 ? "local" : composite.slice(0, at);
              const id = at < 0 ? composite : composite.slice(at + 1);
              return (
                <TerminalDetail
                  terminalId={id}
                  hostId={hid}
                  onBack={bp.isWide() ? undefined : () => terminals.back()}
                  spawning={spawning()}
                  onSpawn={spawn}
                />
              );
            }}
          </Show>
        }
      />
    </div>
  );
}
