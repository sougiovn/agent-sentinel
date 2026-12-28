import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import { useToasts } from "../../app/toasts";
import { ExternalLink } from "../../components/links";
import { HostSection } from "../../components/HostSection";
import { LeashLoader } from "../../components/LeashLoader";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, UiButton } from "../../components/primitives";
import { SplitView } from "../../components/SplitView";
import { useDaemon, useRoutines } from "../../daemon/context";
import type { RoutineItemRow, RoutineListEntry, RoutineRunRow } from "../../daemon/generated/protocol";
import { hostKey, normalizeHostId } from "../../daemon/hosts";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { errorMessage, formatRelativeTime, formatTimestamp, sessionStatusVariant } from "../../lib/format";
import { PrChip, SessionChip } from "../../app/chips";
import type { RouteSelection } from "../../app/route-selection";
import { DetailHeader, EmptyState, LIST_ROW_CLS, ListHeader, ListSkeleton, Notice, listRowState } from "../../components/panes";

export type RoutineItemFilter = "all" | "active" | "done";

export const isRoutineItemDone = (item: Pick<RoutineItemRow, "status">) =>
  item.status.toLowerCase() === "done";

export function filterRoutineItems(items: RoutineItemRow[], mode: RoutineItemFilter): RoutineItemRow[] {
  const shown = items.filter((i) => !i.dismissed);
  if (mode === "done") return shown.filter(isRoutineItemDone);
  if (mode === "active") return shown.filter((i) => !isRoutineItemDone(i));
  return shown;
}

/** Invalid routines first (they need fixing), then by name. */
export function sortRoutines(list: RoutineListEntry[]): RoutineListEntry[] {
  return [...list].sort((a, b) => Number(a.valid) - Number(b.valid) || a.name.localeCompare(b.name));
}

export function formatRoutineTrigger(r: Pick<RoutineListEntry, "schedule" | "interval_sec" | "events">): string {
  const parts: string[] = [];
  if (r.schedule) parts.push(r.schedule);
  if (r.interval_sec) parts.push(`every ${r.interval_sec}s`);
  if (r.events.length > 0) parts.push(`on ${r.events.join(", ")}`);
  return parts.length > 0 ? parts.join(" · ") : "manual";
}

function RoutineListRow(props: { routine: RoutineListEntry; selected: boolean; onSelect: () => void }) {
  const activeItems = () => props.routine.items.filter((i) => !i.dismissed && !isRoutineItemDone(i)).length;
  return (
    <button
      type="button"
      data-routine-id={props.routine.id}
      data-routine-valid={props.routine.valid ? "true" : "false"}
      aria-current={props.selected ? "true" : undefined}
      onClick={() => props.onSelect()}
      class={[LIST_ROW_CLS, "space-y-1.5", listRowState(props.selected)].join(" ")}
    >
      <div class="flex items-start justify-between gap-2">
        <span class="min-w-0 truncate text-sm font-semibold text-foreground pointer-fine:text-xs">{props.routine.name}</span>
        <div class="flex shrink-0 items-center gap-1">
          <Badge variant="secondary">{props.routine.kind === "script" ? "script" : "md"}</Badge>
          <Show when={props.routine.valid} fallback={<Badge variant="destructive">invalid</Badge>}>
            <Badge variant={sessionStatusVariant(props.routine.status)}>{props.routine.status}</Badge>
          </Show>
        </div>
      </div>
      <Show when={!props.routine.valid && props.routine.error}>
        {(err) => <div class="line-clamp-2 font-mono text-[11px] text-status-error">{err()}</div>}
      </Show>
      <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-muted-foreground">
        <span class="min-w-0 max-w-full truncate font-mono">{formatRoutineTrigger(props.routine)}</span>
        <Show when={!props.routine.enabled}>
          <span>disabled</span>
        </Show>
        <Show when={activeItems() > 0}>
          <span class="text-action">{activeItems()} item(s)</span>
        </Show>
        <span class="ml-auto shrink-0">last {formatRelativeTime(props.routine.last_run_at)}</span>
      </div>
    </button>
  );
}

export function RoutineList(props: { selection: RouteSelection }) {
  const daemon = useDaemon();
  const routines = useRoutines();
  const [refreshing, setRefreshing] = createSignal(false);
  const sorted = createMemo(() => sortRoutines(routines()));
  const info = () => daemon.state.status?.routines ?? null;

  async function refresh() {
    setRefreshing(true);
    try {
      await Promise.all([daemon.refreshRoutines(), daemon.refreshStatus()]);
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <div data-routine-list="" class="flex min-h-0 min-w-0 flex-1 flex-col">
      <ListHeader
        title="Routines"
        count={routines().length}
        badges={
          <Show when={info()}>
            {(rs) => (
              <>
                <Badge variant={rs().enabled ? "success" : "secondary"}>{rs().enabled ? "scheduler on" : "scheduler off"}</Badge>
                <Show when={rs().invalid > 0}>
                  <Badge variant="destructive">{rs().invalid} invalid</Badge>
                </Show>
              </>
            )}
          </Show>
        }
        actions={
          <UiButton variant="secondary" size="sm" disabled={refreshing()} onClick={refresh} title="Reload routines from disk">
            {refreshing() ? (
              <>
                <LeashLoader class="h-4 w-4" />
                Checking…
              </>
            ) : (
              <>
                <PhosphorIcon name="arrows-clockwise" class="h-3.5 w-3.5" /> Check
              </>
            )}
          </UiButton>
        }
      >
        <Show when={info()}>
          {(rs) => (
            <div class="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
              <span class="min-w-0 max-w-full truncate font-mono">{rs().dir}</span>
              <Show when={rs().next_run_at}>
                <span class="shrink-0">next run {formatRelativeTime(rs().next_run_at)}</span>
              </Show>
            </div>
          )}
        </Show>
      </ListHeader>
      <div class="scroll-touch min-h-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto px-3 py-3">
        <For each={daemon.hosts()} keyed={(h) => h.id}>
          {(host) => {
            const hostState = () => daemon.stateFor(host().id);
            const hostSorted = createMemo(() => sortRoutines(hostState().routines));
            const hostInfo = () => hostState().status?.routines ?? null;
            return (
              <HostSection
                view="routines"
                host={host()}
                count={hostSorted().length}
                bare={!daemon.hasRemotes()}
                bodyClass="space-y-2"
              >
                <For
                  each={hostSorted()}
                  keyed={(r) => r.id}
                  fallback={
                    <Show
                      when={hostState().loaded}
                      fallback={
                        <ListSkeleton
                          label={daemon.hasRemotes() ? `Loading routines on ${host().name}` : "Loading routines"}
                          rows={daemon.hasRemotes() ? 2 : 5}
                        />
                      }
                    >
                      <Show
                        when={!daemon.hasRemotes()}
                        fallback={<div class="px-2 py-2 text-xs text-muted-foreground">No routines configured.</div>}
                      >
                        <EmptyState>
                          No routines in <span class="font-mono">{hostInfo()?.dir ?? "routines/"}</span>. Add a folder with{" "}
                          <span class="font-mono">ROUTINE.md</span> or <span class="font-mono">routine.toml</span> +{" "}
                          <span class="font-mono">routine.js</span>.
                        </EmptyState>
                      </Show>
                    </Show>
                  }
                >
                  {(r) => (
                    <RoutineListRow
                      routine={r()}
                      selected={
                        props.selection.selected() === r().id &&
                        props.selection.selectedHost() === host().id
                      }
                      onSelect={() =>
                        props.selection.select(r().id, {
                          hostId: host().id,
                          replace: props.selection.selected() !== null,
                        })
                      }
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

function RoutineItemCard(props: {
  routineId: string;
  hostId?: string;
  item: RoutineItemRow;
  onDismiss: (key: string) => Promise<void>;
}) {
  const [dismissing, setDismissing] = createSignal(false);
  async function handleDismiss() {
    setDismissing(true);
    try {
      await props.onDismiss(props.item.item_key);
    } finally {
      setDismissing(false);
    }
  }
  return (
    <div
      data-routine-item={props.item.item_key}
      class="space-y-1.5 rounded-xl border border-border bg-card px-3 py-2.5 text-xs"
    >
      <div class="flex flex-wrap items-center gap-1.5">
        <span class="font-mono font-semibold text-action">{props.item.item_key}</span>
        <Badge variant={sessionStatusVariant(props.item.status)}>{props.item.status}</Badge>
        <div class="ml-auto flex items-center gap-1.5">
          <Show when={props.item.url}>
            {(url) => (
              <ExternalLink
                href={url()}
                class="inline-flex h-6 items-center rounded border border-border px-2 text-[11px] font-medium text-action hover:bg-accent"
              >
                Open <PhosphorIcon name="arrow-square-out" class="ml-1 inline h-3 w-3" />
              </ExternalLink>
            )}
          </Show>
          <UiButton
            size="sm"
            variant="secondary"
            disabled={dismissing() || props.item.dismissed}
            onClick={handleDismiss}
          >
            {dismissing() ? "…" : "Dismiss"}
          </UiButton>
        </div>
      </div>
      <div class="font-medium text-foreground break-words">{props.item.title}</div>
      <Show when={props.item.reason}>{(reason) => <div class="text-muted-foreground">{reason()}</div>}</Show>
      <div class="flex flex-wrap items-center gap-1.5">
        <Show when={props.item.session_id}>{(sid) => <SessionChip sessionId={sid()} hostId={props.hostId} />}</Show>
        <Show when={props.item.pr_id}>{(pid) => <PrChip prId={pid()} hostId={props.hostId} />}</Show>
        <span class="ml-auto text-[10px] text-muted-foreground">updated {formatRelativeTime(props.item.updated_at)}</span>
      </div>
    </div>
  );
}

function RunRow(props: { run: RoutineRunRow; hostId?: string }) {
  const sessionIds = () =>
    props.run.session_ids.length > 0
      ? props.run.session_ids
      : props.run.session_id
        ? [props.run.session_id]
        : [];
  const triggerLabel = () => props.run.trigger || (props.run.manual ? "manual" : "cron");
  return (
    <div data-routine-run={props.run.id} class="space-y-1.5 rounded-xl border border-border bg-card px-3 py-2 text-xs">
      <div class="flex flex-wrap items-center gap-1.5">
        <Badge variant={sessionStatusVariant(props.run.status)}>{props.run.status}</Badge>
        <Badge variant={props.run.manual ? "info" : "secondary"}>{triggerLabel()}</Badge>
        <span class="ml-auto font-mono text-[11px] text-muted-foreground">{formatTimestamp(props.run.started_at)}</span>
      </div>
      <Show when={props.run.reason}>{(r) => <div class="text-muted-foreground">{r()}</div>}</Show>
      <Show when={sessionIds().length > 0}>
        <div class="flex flex-wrap gap-1.5">
          <For each={sessionIds()}>{(sid) => <SessionChip sessionId={sid} hostId={props.hostId} />}</For>
        </div>
      </Show>
      <Show when={props.run.logs.length > 0}>
        <pre
          data-routine-run-logs=""
          class="max-h-40 overflow-y-auto rounded-lg border border-border/60 bg-background/70 p-2 font-mono text-[11px] whitespace-pre-wrap break-words text-muted-foreground"
        >
          {props.run.logs.join("\n")}
        </pre>
      </Show>
    </div>
  );
}

export function RoutineDetail(props: { routineId: string; hostId?: string; onBack?: () => void }) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const hostId = () => normalizeHostId(props.hostId);
  const hostState = () => daemon.stateFor(hostId());
  const hostApi = () => daemon.apiFor(hostId());
  const routine = createMemo(() => hostState().routines.find((r) => r.id === props.routineId) ?? null);
  const [running, setRunning] = createSignal(false);
  const [itemFilter, setItemFilter] = createSignal<RoutineItemFilter>("all");
  const [notice, setNotice] = createSignal<{ ok: boolean; text: string; sessionId?: string | null } | null>(null);

  const visibleItems = createMemo(() => {
    const r = routine();
    return r ? filterRoutineItems(r.items, itemFilter()) : [];
  });

  async function runNow() {
    setRunning(true);
    setNotice(null);
    try {
      const res = await hostApi().runRoutine(props.routineId);
      setNotice(
        res.ok
          ? { ok: true, text: "Routine completed.", sessionId: res.session_id }
          : { ok: false, text: res.error ?? "The routine failed." },
      );
      void daemon.refreshRoutines(hostId());
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setRunning(false);
    }
  }

  async function dismissItem(key: string) {
    try {
      await hostApi().dismissRoutineItem(props.routineId, key);
      void daemon.refreshRoutines(hostId());
    } catch (err) {
      toasts.error(errorMessage(err));
    }
  }

  return (
    <div data-routine-detail={props.routineId} class="flex min-h-0 flex-1 flex-col">
      <Show
        when={routine()}
        fallback={
          <>
            <DetailHeader onBack={props.onBack} title={props.routineId} />
            <div class="p-4">
              <Show when={hostState().loaded} fallback={<ListSkeleton label="Loading the routine" rows={2} />}>
                <EmptyState>This routine no longer exists.</EmptyState>
              </Show>
            </div>
          </>
        }
      >
        {(r) => (
          <>
            <DetailHeader
              onBack={props.onBack}
              eyebrow={r().id}
              title={r().name}
              actions={
                <>
                  <UiButton size="sm" disabled={!r().valid || running()} onClick={runNow}>
                    {running() ? (
                      <>
                        <LeashLoader class="h-4 w-4" />
                        Running…
                      </>
                    ) : (
                      <>
                        <PhosphorIcon name="play" class="h-3.5 w-3.5" /> Run now
                      </>
                    )}
                  </UiButton>
                  <Show when={r().session_id}>{(sid) => <SessionChip sessionId={sid()} hostId={hostId()} />}</Show>
                </>
              }
            >
              <div class="flex flex-wrap items-center gap-1.5">
                <Badge variant="secondary">{r().kind === "script" ? "script" : "markdown"}</Badge>
                <Badge variant={r().valid ? "success" : "destructive"}>{r().valid ? "valid" : "invalid"}</Badge>
                <Badge variant={r().enabled ? "info" : "secondary"}>{r().enabled ? "enabled" : "disabled"}</Badge>
                <Badge variant={sessionStatusVariant(r().status)}>{r().status}</Badge>
              </div>
            </DetailHeader>
            <Show when={notice()}>
              {(n) => (
                <Notice tone={n().ok ? "success" : "error"} onDismiss={() => setNotice(null)}>
                  <span>{n().text}</span>
                  <Show when={n().sessionId}>{(sid) => <SessionChip sessionId={sid()} hostId={hostId()} label="Open session" />}</Show>
                </Notice>
              )}
            </Show>
            <div class="scroll-touch min-h-0 flex-1 space-y-3 overflow-y-auto p-3.5 text-xs">
              <Show when={r().error}>
                {(err) => (
                  <div
                    data-routine-error=""
                    class="rounded-xl border border-status-error/35 bg-status-error/10 px-3 py-2 font-mono text-[11px] whitespace-pre-wrap break-words text-status-error"
                  >
                    {err()}
                  </div>
                )}
              </Show>
              <Show when={r().description}>
                <p class="text-foreground">{r().description}</p>
              </Show>
              <dl class="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1.5 rounded-xl border border-border bg-card p-3">
                <dt class="text-muted-foreground">Trigger</dt>
                <dd class="font-mono">{formatRoutineTrigger(r())}</dd>
                <Show when={r().cwd}>
                  <dt class="text-muted-foreground">Folder</dt>
                  <dd class="font-mono break-all">{r().cwd}</dd>
                </Show>
                <dt class="text-muted-foreground">Last run</dt>
                <dd>{formatRelativeTime(r().last_run_at)}</dd>
                <dt class="text-muted-foreground">Next run</dt>
                <dd>{r().next_run_at ? formatRelativeTime(r().next_run_at) : "—"}</dd>
                <dt class="text-muted-foreground">Definition</dt>
                <dd class="font-mono break-all">{r().dir}</dd>
                <Show when={r().emits.length > 0}>
                  <dt class="text-muted-foreground">Emits</dt>
                  <dd class="space-y-0.5">
                    <For each={r().emits}>
                      {(ev) => (
                        <div>
                          <span class="font-mono text-action">{ev.name}</span>
                          <Show when={ev.description}>
                            <span class="text-muted-foreground"> — {ev.description}</span>
                          </Show>
                        </div>
                      )}
                    </For>
                  </dd>
                </Show>
                <Show when={r().timeout_sec != null}>
                  <dt class="text-muted-foreground">Timeout</dt>
                  <dd class="font-mono">{r().timeout_sec}s</dd>
                </Show>
              </dl>

              <Show when={r().reason}>{(reason) => <div class="text-muted-foreground">{reason()}</div>}</Show>

              <Show when={r().items.length > 0}>
                <section data-routine-items="" class="space-y-2">
                  <div class="flex items-center justify-between gap-2 px-1">
                    <h3 class="text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                      Tracked items ({r().items.filter((i) => !i.dismissed).length})
                    </h3>
                    <div class="flex items-center rounded-md border border-border bg-background p-0.5 text-[11px]">
                      <For each={["all", "active", "done"] as RoutineItemFilter[]}>
                        {(m) => (
                          <button
                            type="button"
                            data-routine-item-filter={m}
                            aria-pressed={itemFilter() === m ? "true" : "false"}
                            onClick={() => setItemFilter(m)}
                            class={[
                              "cursor-pointer touch-manipulation rounded px-2 py-0.5 capitalize transition-colors",
                              itemFilter() === m ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground",
                            ].join(" ")}
                          >
                            {m}
                          </button>
                        )}
                      </For>
                    </div>
                  </div>
                  <For
                    each={visibleItems()}
                    keyed={(item) => item.item_key}
                    fallback={<EmptyState>No matching items.</EmptyState>}
                  >
                    {(item) => (
                      <RoutineItemCard routineId={r().id} hostId={hostId()} item={item()} onDismiss={dismissItem} />
                    )}
                  </For>
                </section>
              </Show>

              <section class="space-y-1.5">
                <h3 class="px-1 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                  Recent runs ({r().recent_runs.length})
                </h3>
                <For each={r().recent_runs} keyed={(run) => run.id} fallback={<EmptyState>No runs yet.</EmptyState>}>
                  {(run) => <RunRow run={run()} hostId={hostId()} />}
                </For>
              </section>
            </div>
          </>
        )}
      </Show>
    </div>
  );
}

/** `#/routines` and `#/routines/{id}`: scheduled & scripted routines, their items, errors and recent runs. */
export function RoutinesView(props: { selection: RouteSelection }) {
  const bp = useBreakpoint();
  const sel = props.selection;
  const selectedComposite = () => {
    const id = sel.selected();
    return id ? hostKey(sel.selectedHost(), id) : null;
  };
  onSettled(() => sel.syncHash());
  return (
    <div data-view-root="routines" class="flex h-full min-h-0 flex-col">
      <SplitView
        railId="routines"
        list={<RoutineList selection={sel} />}
        hasDetail={sel.selected() !== null}
        onBack={() => sel.back()}
        listWidth="w-80 xl:w-96"
        empty={
          <div class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <h2 class="text-base font-semibold">Routines</h2>
            <p class="max-w-md text-xs text-muted-foreground">
              Routines automate your workflow on a schedule, polling interval, or event — using Markdown prompts or Bun/TypeScript scripts.
            </p>
          </div>
        }
        detail={
          <Show when={selectedComposite()} keyed>
            {(composite: string) => {
              const at = composite.indexOf("\0");
              const hid = at < 0 ? "local" : composite.slice(0, at);
              const id = at < 0 ? composite : composite.slice(at + 1);
              return <RoutineDetail routineId={id} hostId={hid} onBack={bp.isWide() ? undefined : () => sel.back()} />;
            }}
          </Show>
        }
      />
    </div>
  );
}
