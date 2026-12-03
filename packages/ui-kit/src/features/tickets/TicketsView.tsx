import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import { useToasts } from "../../app/toasts";
import { ExternalLink } from "../../components/links";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, UiButton } from "../../components/primitives";
import { SplitView } from "../../components/SplitView";
import { useDaemon, useTickets } from "../../daemon/context";
import type { TicketRow } from "../../daemon/generated/protocol";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { errorMessage, formatRelativeTime, formatTimestamp, sessionStatusVariant } from "../../lib/format";
import { PrChip, SessionChip } from "../../app/chips";
import type { RouteSelection } from "../../app/route-selection";
import { DetailHeader, EmptyState, LIST_ROW_CLS, ListHeader, ListSkeleton, Notice, listRowState } from "../../components/panes";
export type TicketFilter = "all" | "active" | "done";

export const isTicketDone = (t: Pick<TicketRow, "last_status">) => t.last_status.toLowerCase() === "done";

/** Dismissed tickets are hidden; "active" is everything not done yet. */
export function filterTickets(tickets: TicketRow[], mode: TicketFilter): TicketRow[] {
  const shown = tickets.filter((t) => !t.dismissed);
  if (mode === "done") return shown.filter(isTicketDone);
  if (mode === "active") return shown.filter((t) => !isTicketDone(t));
  return shown;
}

function TicketListRow(props: { ticket: TicketRow; selected: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      data-ticket-key={props.ticket.key}
      aria-current={props.selected ? "true" : undefined}
      onClick={() => props.onSelect()}
      class={[LIST_ROW_CLS, "space-y-1.5", listRowState(props.selected)].join(" ")}
    >
      <div class="flex items-start justify-between gap-2">
        <span class="font-mono font-semibold text-sky-300">{props.ticket.key}</span>
        <Badge variant={sessionStatusVariant(props.ticket.last_status)}>{props.ticket.last_status}</Badge>
      </div>
      <div class="text-sm font-medium break-words text-foreground pointer-fine:text-xs">
        {props.ticket.summary || props.ticket.key}
      </div>
      <div class="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
        <span class="truncate font-mono">{props.ticket.cwd}</span>
        <span class="shrink-0">picked {formatRelativeTime(props.ticket.picked_at)}</span>
      </div>
    </button>
  );
}

export function TicketList(props: { selection: RouteSelection }) {
  const daemon = useDaemon();
  const tickets = useTickets();
  const toasts = useToasts();
  const [mode, setMode] = createSignal<TicketFilter>("all");
  const [checking, setChecking] = createSignal(false);
  const [notice, setNotice] = createSignal<string | null>(null);
  const visible = createMemo(() => filterTickets(tickets(), mode()));
  const source = () => daemon.state.status?.jira ?? null;

  async function checkNow() {
    setChecking(true);
    setNotice(null);
    try {
      const res = await daemon.api.checkTickets();
      setNotice(res.tickets.length > 0 ? `Picked up ${res.tickets.length} ticket(s): ${res.tickets.join(", ")}` : "No new tickets.");
      void daemon.refreshTickets();
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setChecking(false);
    }
  }

  return (
    <div data-ticket-list="" class="flex min-h-0 flex-1 flex-col">
      <ListHeader
        title="Tickets"
        count={tickets().filter((t) => !t.dismissed).length}
        badges={
          <Show when={source()}>
            {(src) => (
              <Badge variant={src().enabled ? "success" : "secondary"}>
                {src().enabled ? `label: ${src().label}` : "polling off"}
              </Badge>
            )}
          </Show>
        }
        actions={
          <UiButton variant="secondary" size="sm" disabled={checking()} onClick={checkNow}>
            {checking() ? (
              "Checking…"
            ) : (
              <>
                <PhosphorIcon name="arrows-clockwise" class="h-3.5 w-3.5" /> Check now
              </>
            )}
          </UiButton>
        }
      >
        <div class="mt-2 flex items-center justify-between gap-2">
          <div class="flex items-center rounded-md border border-border bg-background p-0.5 text-xs">
            <For each={["all", "active", "done"] as TicketFilter[]}>
              {(m) => (
                <button
                  type="button"
                  data-ticket-filter={m}
                  aria-pressed={mode() === m ? "true" : "false"}
                  onClick={() => void setMode(m)}
                  class={[
                    "cursor-pointer touch-manipulation rounded px-2 py-0.5 capitalize transition-colors pointer-coarse:px-3 pointer-coarse:py-1.5",
                    mode() === m ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground",
                  ].join(" ")}
                >
                  {m}
                </button>
              )}
            </For>
          </div>
          <Show when={source()?.next_poll_at}>
            {(at) => <span class="text-[11px] text-muted-foreground">next poll {formatRelativeTime(at())}</span>}
          </Show>
        </div>
      </ListHeader>
      <Show when={source()?.error}>{(err) => <Notice tone="error">Ticket polling failed: {err()}</Notice>}</Show>
      <Show when={notice()}>
        {(text) => (
          <Notice tone="info" onDismiss={() => setNotice(null)}>
            {text()}
          </Notice>
        )}
      </Show>
      <div class="scroll-touch min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-3">
        <For
          each={visible()}
          keyed={(t) => t.key}
          fallback={
            <Show when={daemon.state.loaded} fallback={<ListSkeleton label="Loading tickets" />}>
              <EmptyState>No tickets here. Enable ticket polling in Settings, or check now.</EmptyState>
            </Show>
          }
        >
          {(t) => (
            <TicketListRow
              ticket={t()}
              selected={props.selection.selected() === t().key}
              onSelect={() => props.selection.select(t().key, { replace: props.selection.selected() !== null })}
            />
          )}
        </For>
      </div>
    </div>
  );
}

export function TicketDetail(props: { ticketKey: string; onBack?: () => void; onRemoved: () => void }) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const ticket = createMemo(() => daemon.state.tickets.find((t) => t.key === props.ticketKey) ?? null);
  const [dismissing, setDismissing] = createSignal(false);

  async function dismiss() {
    setDismissing(true);
    try {
      await daemon.api.dismissTicket(props.ticketKey);
      props.onRemoved();
      void daemon.refreshTickets();
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setDismissing(false);
    }
  }

  return (
    <div data-ticket-detail={props.ticketKey} class="flex min-h-0 flex-1 flex-col">
      <Show
        when={ticket()}
        fallback={
          <>
            <DetailHeader onBack={props.onBack} title={props.ticketKey} />
            <div class="p-4">
              <Show when={daemon.state.loaded} fallback={<ListSkeleton label="Loading the ticket" rows={2} />}>
                <EmptyState>This ticket is no longer tracked.</EmptyState>
              </Show>
            </div>
          </>
        }
      >
        {(t) => (
          <>
            <DetailHeader
              onBack={props.onBack}
              eyebrow={t().key}
              title={t().summary || t().key}
              actions={
                <>
                  <ExternalLink
                    href={t().url}
                    class="inline-flex h-7 items-center rounded-md border border-border px-2.5 text-xs font-medium text-sky-400 hover:bg-accent pointer-coarse:h-8"
                  >
                    Open ticket <PhosphorIcon name="arrow-square-out" class="ml-1 inline h-3 w-3" />
                  </ExternalLink>
                  <UiButton size="sm" variant="destructive" disabled={dismissing() || t().dismissed} onClick={dismiss}>
                    {dismissing() ? "Dismissing…" : "Dismiss"}
                  </UiButton>
                </>
              }
            >
              <div class="flex flex-wrap items-center gap-1.5">
                <Badge variant={sessionStatusVariant(t().last_status)}>{t().last_status}</Badge>
                <SessionChip sessionId={t().session_id} />
                <Show when={t().pr_id}>{(id) => <PrChip prId={id()} />}</Show>
              </div>
            </DetailHeader>
            <div class="scroll-touch min-h-0 flex-1 space-y-3 overflow-y-auto p-3.5 text-xs">
              <Show when={t().last_reason}>
                {(reason) => <div class="rounded-xl border border-border bg-card p-3 text-foreground">{reason()}</div>}
              </Show>
              <dl class="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1.5 rounded-xl border border-border bg-card p-3">
                <dt class="text-muted-foreground">Folder</dt>
                <dd class="font-mono break-all">{t().cwd}</dd>
                <dt class="text-muted-foreground">Picked up</dt>
                <dd>{formatTimestamp(t().picked_at)}</dd>
                <dt class="text-muted-foreground">Session</dt>
                <dd class="font-mono break-all">{t().session_id}</dd>
              </dl>
            </div>
          </>
        )}
      </Show>
    </div>
  );
}

/** `#/tickets` and `#/tickets/{key}`: tickets the agents picked up, with their session and PR. */
export function TicketsView(props: { selection: RouteSelection }) {
  const bp = useBreakpoint();
  const sel = props.selection;
  onSettled(() => sel.syncHash());
  return (
    <div data-view-root="tickets" class="flex h-full min-h-0 flex-col">
      <SplitView
        list={<TicketList selection={sel} />}
        hasDetail={sel.selected() !== null}
        onBack={() => sel.back()}
        listWidth="w-80 xl:w-96"
        empty={
          <div class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <h2 class="text-base font-semibold">Tickets</h2>
            <p class="max-w-md text-xs text-muted-foreground">
              Sentinel picks up labelled tickets and starts an agent session for each. Pick one to see its session and PR.
            </p>
          </div>
        }
        detail={
          <Show when={sel.selected()} keyed>
            {(key: string) => (
              <TicketDetail
                ticketKey={key}
                onBack={bp.isWide() ? undefined : () => sel.back()}
                onRemoved={() => sel.select(null, { replace: true })}
              />
            )}
          </Show>
        }
      />
    </div>
  );
}

