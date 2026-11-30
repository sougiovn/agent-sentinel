import { For, Show, createSignal } from "solid-js";
import { api } from "../lib/api";
import { formatRelativeTime, formatTimestamp, sessionStatusVariant } from "@sentinel/ui-kit/lib";
import type { RoutineListEntry, RoutinesStatusInfo } from "@sentinel/ui-kit/daemon";
import { Badge, UiButton } from "../components/ui/primitives";

export function RoutinesView(props: {
  routines: RoutineListEntry[];
  routinesStatus: RoutinesStatusInfo | null;
  onRefreshData: () => Promise<void>;
  onJumpToSession: (sessionId: string) => void;
  onError: (msg: string) => void;
}) {
  const [runningId, setRunningId] = createSignal<string | null>(null);
  const [runNotice, setRunNotice] = createSignal<{
    ok: boolean;
    text: string;
    sessionId?: string | null;
  } | null>(null);
  const [refreshing, setRefreshing] = createSignal(false);

  async function handleRunNow(routineId: string) {
    setRunningId(routineId);
    setRunNotice(null);
    try {
      const res = await api.runRoutine(routineId);
      if (res.ok) {
        setRunNotice({
          ok: true,
          text: `Triggered routine "${routineId}".`,
          sessionId: res.session_id,
        });
      } else {
        setRunNotice({
          ok: false,
          text: res.error ?? `Failed to trigger routine "${routineId}".`,
        });
      }
      await props.onRefreshData();
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningId(null);
    }
  }

  async function handleRefresh() {
    setRefreshing(true);
    try {
      await props.onRefreshData();
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <div class="flex h-full min-h-0 flex-col overflow-hidden">
      {/* Header */}
      <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/40 px-4 py-2">
        <div class="flex flex-wrap items-center gap-2">
          <h2 class="text-sm font-semibold">Cron Routines</h2>
          <Badge variant="secondary">{props.routines.length}</Badge>
          <Show when={props.routinesStatus}>
            {(rs) => (
              <>
                <Badge variant={rs().enabled ? "success" : "secondary"}>
                  {rs().enabled ? "scheduler enabled" : "scheduler disabled"}
                </Badge>
                <Show when={rs().invalid > 0}>
                  <Badge variant="destructive">{rs().invalid} invalid</Badge>
                </Show>
                <span class="truncate font-mono text-[11px] text-muted-foreground">
                  {rs().dir}
                </span>
                <Show when={rs().next_run_at}>
                  <span class="text-[11px] text-muted-foreground">
                    · next run {formatRelativeTime(rs().next_run_at)}
                  </span>
                </Show>
              </>
            )}
          </Show>
        </div>

        <UiButton variant="outline" size="sm" disabled={refreshing()} onClick={handleRefresh}>
          {refreshing() ? "Refreshing…" : "Refresh"}
        </UiButton>
      </div>

      {/* Run notice */}
      <Show when={runNotice()}>
        {(notice) => (
          <div
            class={[
              "flex shrink-0 items-center justify-between gap-2 border-b px-4 py-1.5 text-xs",
              notice().ok
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                : "border-red-500/30 bg-red-500/10 text-red-300",
            ]}
          >
            <div class="flex items-center gap-2">
              <span>{notice().text}</span>
              <Show when={notice().sessionId}>
                {(sid) => (
                  <button
                    type="button"
                    onClick={() => props.onJumpToSession(sid())}
                    class="underline font-medium hover:text-white cursor-pointer"
                  >
                    Open Session →
                  </button>
                )}
              </Show>
            </div>
            <button
              type="button"
              onClick={() => setRunNotice(null)}
              class="underline opacity-80 hover:opacity-100 cursor-pointer"
            >
              dismiss
            </button>
          </div>
        )}
      </Show>

      {/* Routines List */}
      <div class="flex-1 overflow-y-auto p-4 space-y-3">
        <Show
          when={props.routines.length > 0}
          fallback={
            <div class="rounded-md border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
              No routines found in{" "}
              <span class="font-mono">{props.routinesStatus?.dir ?? "routines/"}</span>. Add a
              subdirectory containing <span class="font-mono">ROUTINE.md</span> with cron frontmatter.
            </div>
          }
        >
          <For each={props.routines} keyed={(r) => r.id}>
            {(routine) => (
              <div class="rounded-lg border border-border bg-card p-4 text-xs space-y-3">
                {/* Top row */}
                <div class="flex flex-wrap items-start justify-between gap-3">
                  <div class="min-w-0 space-y-1">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="text-sm font-semibold text-foreground">{routine().name}</span>
                      <span class="font-mono text-[11px] text-muted-foreground">
                        ({routine().id})
                      </span>
                      <Badge variant={routine().valid ? "success" : "destructive"}>
                        {routine().valid ? "valid" : "error"}
                      </Badge>
                      <Badge variant={routine().enabled ? "info" : "secondary"}>
                        {routine().enabled ? "enabled" : "disabled"}
                      </Badge>
                      <Badge variant={sessionStatusVariant(routine().status)}>
                        {routine().status}
                      </Badge>
                    </div>

                    <Show when={routine().description}>
                      <p class="text-muted-foreground">{routine().description}</p>
                    </Show>

                    <div class="flex flex-wrap items-center gap-3 font-mono text-[11px] text-muted-foreground">
                      <span>schedule: {routine().schedule ?? "none"}</span>
                      <Show when={routine().cwd}>
                        {(cwd) => <span>cwd: {cwd()}</span>}
                      </Show>
                      <span>last: {formatRelativeTime(routine().last_run_at)}</span>
                      <span>next: {formatRelativeTime(routine().next_run_at)}</span>
                    </div>
                  </div>

                  <div class="flex items-center gap-1.5">
                    <Show when={routine().session_id}>
                      {(sid) => (
                        <UiButton
                          size="sm"
                          variant="outline"
                          onClick={() => props.onJumpToSession(sid())}
                        >
                          Jump to Session
                        </UiButton>
                      )}
                    </Show>
                    <UiButton
                      size="sm"
                      variant="default"
                      disabled={!routine().valid || runningId() === routine().id}
                      onClick={() => handleRunNow(routine().id)}
                    >
                      {runningId() === routine().id ? "Running…" : "Run Now"}
                    </UiButton>
                  </div>
                </div>

                {/* Error or Reason */}
                <Show when={routine().error}>
                  {(err) => (
                    <div class="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 font-mono text-[11px] text-red-300">
                      Config error: {err()}
                    </div>
                  )}
                </Show>
                <Show when={routine().reason}>
                  {(reason) => (
                    <div class="text-[11px] text-muted-foreground">Status note: {reason()}</div>
                  )}
                </Show>

                {/* Recent Runs */}
                <div class="border-t border-border/70 pt-2.5 space-y-1.5">
                  <div class="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Recent Runs ({routine().recent_runs.length})
                  </div>
                  <Show
                    when={routine().recent_runs.length > 0}
                    fallback={
                      <div class="text-[11px] text-muted-foreground">No recorded runs yet.</div>
                    }
                  >
                    <div class="overflow-x-auto rounded-md border border-border/70">
                      <table class="w-full text-left text-[11px]">
                        <thead class="bg-muted/50 text-muted-foreground">
                          <tr>
                            <th class="px-2.5 py-1.5 font-medium">Started</th>
                            <th class="px-2.5 py-1.5 font-medium">Trigger</th>
                            <th class="px-2.5 py-1.5 font-medium">Status</th>
                            <th class="px-2.5 py-1.5 font-medium">Reason</th>
                            <th class="px-2.5 py-1.5 font-medium text-right">Session</th>
                          </tr>
                        </thead>
                        <tbody class="divide-y divide-border/50">
                          <For each={routine().recent_runs} keyed={(run) => run.id}>
                            {(run) => (
                              <tr class="hover:bg-muted/30">
                                <td class="px-2.5 py-1.5 font-mono text-muted-foreground">
                                  {formatTimestamp(run().started_at)}
                                </td>
                                <td class="px-2.5 py-1.5">
                                  <Badge variant={run().manual ? "info" : "secondary"}>
                                    {run().manual ? "manual" : "cron"}
                                  </Badge>
                                </td>
                                <td class="px-2.5 py-1.5">
                                  <Badge variant={sessionStatusVariant(run().status)}>
                                    {run().status}
                                  </Badge>
                                </td>
                                <td class="px-2.5 py-1.5 text-muted-foreground">
                                  {run().reason ?? "—"}
                                </td>
                                <td class="px-2.5 py-1.5 text-right">
                                  <Show when={run().session_id} fallback={<span class="text-muted-foreground">—</span>}>
                                    {(sid) => (
                                      <button
                                        type="button"
                                        onClick={() => props.onJumpToSession(sid())}
                                        class="font-mono text-sky-300 hover:underline cursor-pointer"
                                      >
                                        {sid().slice(0, 10)} ↗
                                      </button>
                                    )}
                                  </Show>
                                </td>
                              </tr>
                            )}
                          </For>
                        </tbody>
                      </table>
                    </div>
                  </Show>
                </div>
              </div>
            )}
          </For>
        </Show>
      </div>
    </div>
  );
}
