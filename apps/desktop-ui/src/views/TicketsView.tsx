import { For, Show, createMemo, createSignal } from "solid-js";
import { api } from "../lib/api";
import { formatRelativeTime, sessionStatusVariant } from "../lib/format";
import type { JiraStatusInfo, TicketRow } from "../lib/types";
import { Badge, UiButton } from "../components/ui/primitives";

export function TicketsView(props: {
  tickets: TicketRow[];
  jiraStatus: JiraStatusInfo | null;
  onRefreshData: () => Promise<void>;
  onJumpToSession: (sessionId: string) => void;
  onJumpToPr: (prId: string) => void;
  onError: (msg: string) => void;
}) {
  const [polling, setPolling] = createSignal(false);
  const [pollResult, setPollResult] = createSignal<string | null>(null);
  const [filterMode, setFilterMode] = createSignal<"all" | "active" | "done">("all");
  const [dismissingKey, setDismissingKey] = createSignal<string | null>(null);

  const filteredTickets = createMemo(() => {
    const mode = filterMode();
    if (mode === "all") return props.tickets;
    if (mode === "done") {
      return props.tickets.filter((t) => t.last_status.toLowerCase() === "done");
    }
    return props.tickets.filter((t) => t.last_status.toLowerCase() !== "done");
  });

  async function handlePollJira() {
    setPolling(true);
    setPollResult(null);
    try {
      const res = await api.checkTickets();
      setPollResult(
        res.tickets.length > 0
          ? `Picked up ${res.tickets.length} ticket(s): ${res.tickets.join(", ")}`
          : "Jira polled — no new tickets.",
      );
      await props.onRefreshData();
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setPolling(false);
    }
  }

  async function handleDismiss(key: string) {
    setDismissingKey(key);
    try {
      await api.dismissTicket(key);
      await props.onRefreshData();
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setDismissingKey(null);
    }
  }

  return (
    <div class="flex h-full min-h-0 flex-col overflow-hidden">
      {/* Header Bar */}
      <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/40 px-4 py-2">
        <div class="flex flex-wrap items-center gap-2">
          <h2 class="text-sm font-semibold">Jira Tickets</h2>
          <Badge variant="secondary">{props.tickets.length}</Badge>
          <Show when={props.jiraStatus}>
            {(js) => (
              <>
                <Badge variant={js().enabled ? "success" : "secondary"}>
                  {js().enabled ? `enabled · label:${js().label}` : "disabled"}
                </Badge>
                <Show when={js().next_poll_at}>
                  <span class="text-[11px] text-muted-foreground">
                    next poll {formatRelativeTime(js().next_poll_at)}
                  </span>
                </Show>
              </>
            )}
          </Show>
        </div>

        <div class="flex items-center gap-2">
          <div class="flex items-center rounded-md border border-border bg-background p-0.5 text-xs">
            {(["all", "active", "done"] as const).map((m) => (
              <button
                type="button"
                onClick={() => setFilterMode(m)}
                class={[
                  "rounded px-2 py-0.5 capitalize cursor-pointer transition-colors",
                  filterMode() === m
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                ]}
              >
                {m}
              </button>
            ))}
          </div>
          <UiButton variant="default" size="sm" disabled={polling()} onClick={handlePollJira}>
            {polling() ? "Polling Jira…" : "Poll Jira Now"}
          </UiButton>
        </div>
      </div>

      {/* Jira error or poll notice */}
      <Show when={props.jiraStatus?.error}>
        {(err) => (
          <div class="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-1.5 text-xs text-red-300">
            Jira error: {err()}
          </div>
        )}
      </Show>
      <Show when={pollResult()}>
        {(msg) => (
          <div class="flex shrink-0 items-center justify-between border-b border-sky-500/30 bg-sky-500/10 px-4 py-1.5 text-xs text-sky-300">
            <span>{msg()}</span>
            <button
              type="button"
              onClick={() => setPollResult(null)}
              class="underline cursor-pointer"
            >
              dismiss
            </button>
          </div>
        )}
      </Show>

      {/* Tickets List */}
      <div class="flex-1 overflow-y-auto p-4">
        <Show
          when={filteredTickets().length > 0}
          fallback={
            <div class="rounded-md border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
              No Jira tickets found. Enable Jira polling in Settings or click "Poll Jira Now".
            </div>
          }
        >
          <div class="grid grid-cols-1 gap-3 lg:grid-cols-2">
            <For each={filteredTickets()} keyed={(t) => t.key}>
              {(ticket) => (
                <div class="flex flex-col justify-between gap-3 rounded-lg border border-border bg-card p-3.5 text-xs">
                  <div class="space-y-1.5">
                    <div class="flex items-start justify-between gap-2">
                      <div class="flex flex-wrap items-center gap-2 min-w-0">
                        <a
                          href={ticket().url}
                          target="_blank"
                          rel="noreferrer"
                          class="font-mono font-semibold text-sky-300 hover:underline"
                        >
                          {ticket().key} ↗
                        </a>
                        <Badge variant={sessionStatusVariant(ticket().last_status)}>
                          {ticket().last_status}
                        </Badge>
                        <Show when={ticket().pr_id}>
                          {(prId) => (
                            <button
                              type="button"
                              onClick={() => props.onJumpToPr(prId())}
                              class="rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] text-sky-300 hover:bg-sky-500/20 cursor-pointer"
                            >
                              {prId()}
                            </button>
                          )}
                        </Show>
                      </div>
                      <span class="shrink-0 text-[10px] text-muted-foreground">
                        picked {formatRelativeTime(ticket().picked_at)}
                      </span>
                    </div>

                    <div class="text-sm font-medium text-foreground">
                      {ticket().summary ?? "(no summary)"}
                    </div>

                    <Show when={ticket().last_reason}>
                      {(reason) => (
                        <div class="text-muted-foreground">{reason()}</div>
                      )}
                    </Show>

                    <div class="truncate font-mono text-[11px] text-muted-foreground">
                      {ticket().cwd}
                    </div>
                  </div>

                  <div class="flex items-center justify-between gap-2 border-t border-border/70 pt-2.5">
                    <span class="truncate font-mono text-[10px] text-muted-foreground">
                      session: {ticket().session_id.slice(0, 12)}
                    </span>
                    <div class="flex items-center gap-1.5">
                      <UiButton
                        size="sm"
                        variant="outline"
                        onClick={() => props.onJumpToSession(ticket().session_id)}
                      >
                        Jump to Session
                      </UiButton>
                      <UiButton
                        size="sm"
                        variant="destructive"
                        disabled={dismissingKey() === ticket().key}
                        onClick={() => handleDismiss(ticket().key)}
                      >
                        {dismissingKey() === ticket().key ? "Dismissing…" : "Dismiss"}
                      </UiButton>
                    </div>
                  </div>
                </div>
              )}
            </For>
          </div>
        </Show>
      </div>
    </div>
  );
}
