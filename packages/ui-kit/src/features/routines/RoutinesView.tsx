import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import { useToasts } from "../../app/toasts";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, UiButton } from "../../components/primitives";
import { SplitView } from "../../components/SplitView";
import { useDaemon, useRoutines } from "../../daemon/context";
import type { RoutineListEntry, RoutineRunRow } from "../../daemon/generated/protocol";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { errorMessage, formatRelativeTime, formatTimestamp, sessionStatusVariant } from "../../lib/format";
import { SessionChip } from "../../app/chips";
import type { RouteSelection } from "../../app/route-selection";
import { DetailHeader, EmptyState, LIST_ROW_CLS, ListHeader, ListSkeleton, Notice, listRowState } from "../../components/panes";
/** Invalid routines first (they need fixing), then by name. */
export function sortRoutines(list: RoutineListEntry[]): RoutineListEntry[] {
  return [...list].sort((a, b) => Number(a.valid) - Number(b.valid) || a.name.localeCompare(b.name));
}

function RoutineListRow(props: { routine: RoutineListEntry; selected: boolean; onSelect: () => void }) {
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
        <Show when={props.routine.valid} fallback={<Badge variant="destructive">invalid</Badge>}>
          <Badge variant={sessionStatusVariant(props.routine.status)}>{props.routine.status}</Badge>
        </Show>
      </div>
      <Show when={!props.routine.valid && props.routine.error}>
        {(err) => <div class="line-clamp-2 font-mono text-[11px] text-red-400">{err()}</div>}
      </Show>
      <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-muted-foreground">
        <Show when={props.routine.schedule}>{(sc) => <span class="font-mono">{sc()}</span>}</Show>
        <Show when={!props.routine.enabled}>
          <span>disabled</span>
        </Show>
        <span class="ml-auto">last {formatRelativeTime(props.routine.last_run_at)}</span>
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
    <div data-routine-list="" class="flex min-h-0 flex-1 flex-col">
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
              "Checking…"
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
            <div class="mt-1.5 flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
              <span class="truncate font-mono">{rs().dir}</span>
              <Show when={rs().next_run_at}>
                <span>next run {formatRelativeTime(rs().next_run_at)}</span>
              </Show>
            </div>
          )}
        </Show>
      </ListHeader>
      <div class="scroll-touch min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-3">
        <For
          each={sorted()}
          keyed={(r) => r.id}
          fallback={
            <Show when={daemon.state.loaded} fallback={<ListSkeleton label="Loading routines" />}>
              <EmptyState>
                No routines in <span class="font-mono">{info()?.dir ?? "routines/"}</span>. Add a folder with a{" "}
                <span class="font-mono">ROUTINE.md</span> that has a cron schedule in its frontmatter.
              </EmptyState>
            </Show>
          }
        >
          {(r) => (
            <RoutineListRow
              routine={r()}
              selected={props.selection.selected() === r().id}
              onSelect={() => props.selection.select(r().id, { replace: props.selection.selected() !== null })}
            />
          )}
        </For>
      </div>
    </div>
  );
}

function RunRow(props: { run: RoutineRunRow }) {
  return (
    <div data-routine-run={props.run.id} class="space-y-1 rounded-xl border border-border bg-card px-3 py-2 text-xs">
      <div class="flex flex-wrap items-center gap-1.5">
        <Badge variant={sessionStatusVariant(props.run.status)}>{props.run.status}</Badge>
        <Badge variant={props.run.manual ? "info" : "secondary"}>{props.run.manual ? "manual" : "cron"}</Badge>
        <span class="ml-auto font-mono text-[11px] text-muted-foreground">{formatTimestamp(props.run.started_at)}</span>
      </div>
      <Show when={props.run.reason}>{(r) => <div class="text-muted-foreground">{r()}</div>}</Show>
      <Show when={props.run.session_id}>{(sid) => <SessionChip sessionId={sid()} />}</Show>
    </div>
  );
}

export function RoutineDetail(props: { routineId: string; onBack?: () => void }) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const routine = createMemo(() => daemon.state.routines.find((r) => r.id === props.routineId) ?? null);
  const [running, setRunning] = createSignal(false);
  const [notice, setNotice] = createSignal<{ ok: boolean; text: string; sessionId?: string | null } | null>(null);

  async function runNow() {
    setRunning(true);
    setNotice(null);
    try {
      const res = await daemon.api.runRoutine(props.routineId);
      setNotice(
        res.ok
          ? { ok: true, text: "Routine started.", sessionId: res.session_id }
          : { ok: false, text: res.error ?? "The routine didn't start." },
      );
      void daemon.refreshRoutines();
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setRunning(false);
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
              <Show when={daemon.state.loaded} fallback={<ListSkeleton label="Loading the routine" rows={2} />}>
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
                      "Starting…"
                    ) : (
                      <>
                        <PhosphorIcon name="play" class="h-3.5 w-3.5" /> Run now
                      </>
                    )}
                  </UiButton>
                  <Show when={r().session_id}>{(sid) => <SessionChip sessionId={sid()} />}</Show>
                </>
              }
            >
              <div class="flex flex-wrap items-center gap-1.5">
                <Badge variant={r().valid ? "success" : "destructive"}>{r().valid ? "valid" : "invalid"}</Badge>
                <Badge variant={r().enabled ? "info" : "secondary"}>{r().enabled ? "enabled" : "disabled"}</Badge>
                <Badge variant={sessionStatusVariant(r().status)}>{r().status}</Badge>
              </div>
            </DetailHeader>
            <Show when={notice()}>
              {(n) => (
                <Notice tone={n().ok ? "success" : "error"} onDismiss={() => setNotice(null)}>
                  <span>{n().text}</span>
                  <Show when={n().sessionId}>{(sid) => <SessionChip sessionId={sid()} label="Open session" />}</Show>
                </Notice>
              )}
            </Show>
            <div class="scroll-touch min-h-0 flex-1 space-y-3 overflow-y-auto p-3.5 text-xs">
              <Show when={r().error}>
                {(err) => (
                  <div
                    data-routine-error=""
                    class="rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 font-mono text-[11px] whitespace-pre-wrap break-words text-red-300"
                  >
                    {err()}
                  </div>
                )}
              </Show>
              <Show when={r().description}>
                <p class="text-foreground">{r().description}</p>
              </Show>
              <dl class="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1.5 rounded-xl border border-border bg-card p-3">
                <dt class="text-muted-foreground">Schedule</dt>
                <dd class="font-mono">{r().schedule ?? "none"}</dd>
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
              </dl>
              <Show when={r().reason}>{(reason) => <div class="text-muted-foreground">{reason()}</div>}</Show>
              <section class="space-y-1.5">
                <h3 class="px-1 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                  Recent runs ({r().recent_runs.length})
                </h3>
                <For each={r().recent_runs} keyed={(run) => run.id} fallback={<EmptyState>No runs yet.</EmptyState>}>
                  {(run) => <RunRow run={run()} />}
                </For>
              </section>
            </div>
          </>
        )}
      </Show>
    </div>
  );
}

/** `#/routines` and `#/routines/{id}`: scheduled routines, their errors and recent runs. */
export function RoutinesView(props: { selection: RouteSelection }) {
  const bp = useBreakpoint();
  const sel = props.selection;
  onSettled(() => sel.syncHash());
  return (
    <div data-view-root="routines" class="flex h-full min-h-0 flex-col">
      <SplitView
        list={<RoutineList selection={sel} />}
        hasDetail={sel.selected() !== null}
        onBack={() => sel.back()}
        listWidth="w-80 xl:w-96"
        empty={
          <div class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <h2 class="text-base font-semibold">Routines</h2>
            <p class="max-w-md text-xs text-muted-foreground">
              Routines start an agent session on a cron schedule. Pick one to run it now or see its recent runs.
            </p>
          </div>
        }
        detail={
          <Show when={sel.selected()} keyed>
            {(id: string) => <RoutineDetail routineId={id} onBack={bp.isWide() ? undefined : () => sel.back()} />}
          </Show>
        }
      />
    </div>
  );
}

