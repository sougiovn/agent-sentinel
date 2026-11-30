import { For, Show, createMemo, createSignal } from "solid-js";
import { api } from "../lib/api";
import {
  agentShortName,
  folderName,
  formatRelativeTime,
  stringifyCompact,
} from "@sentinel/ui-kit/lib";
import type { PendingApproval, SessionSummary } from "@sentinel/ui-kit/daemon";
import { Badge, UiButton } from "../components/ui/primitives";

function ApprovalInboxCard(props: {
  approval: PendingApproval;
  session: SessionSummary | undefined;
  onOpenChat: (sessionId: string) => void;
  onError: (msg: string) => void;
}) {
  const [expanded, setExpanded] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const rawInput = createMemo(() => stringifyCompact(props.approval.raw_input));

  async function decide(optionId: string | null) {
    setBusy(true);
    try {
      await api.resolveApproval(props.approval.session_id, props.approval.request_id, {
        option_id: optionId,
      });
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="rounded-2xl border border-amber-500/35 bg-card p-4 shadow-sm space-y-3">
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-1.5">
            <Badge variant="warning">Pending</Badge>
            <Show when={props.session}>
              {(s) => (
                <>
                  <Badge variant="default" class="font-mono">
                    {agentShortName(s().agent)}
                  </Badge>
                  <span class="truncate text-xs text-muted-foreground">
                    {s().title || folderName(s().cwd)}
                  </span>
                </>
              )}
            </Show>
          </div>
          <div class="mt-1.5 text-sm font-semibold text-foreground break-words">
            {props.approval.title}
          </div>
        </div>
        <span class="text-[11px] text-muted-foreground shrink-0">
          {formatRelativeTime(props.approval.created_at_ms)}
        </span>
      </div>

      <Show when={rawInput().length > 0}>
        <div>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            class="text-xs font-medium text-sky-400 active:opacity-75"
          >
            {expanded() ? "▾ Hide tool input" : "▸ Inspect tool input"}
          </button>
          <Show when={expanded()}>
            <pre class="mt-2 max-h-52 overflow-auto rounded-lg border border-border bg-[#0c0d10] p-2.5 font-mono text-[11px] text-zinc-200 whitespace-pre-wrap break-all">
              {rawInput()}
            </pre>
          </Show>
        </div>
      </Show>

      <div class="flex flex-wrap gap-2">
        <Show
          when={props.approval.options.length > 0}
          fallback={
            <>
              <UiButton
                variant="success"
                size="lg"
                class="flex-1"
                disabled={busy()}
                onClick={() => decide("allow")}
              >
                Allow
              </UiButton>
              <UiButton
                variant="destructive"
                size="lg"
                class="flex-1"
                disabled={busy()}
                onClick={() => decide(null)}
              >
                Deny
              </UiButton>
            </>
          }
        >
          <For each={props.approval.options} keyed={(o) => o.option_id}>
            {(opt) => {
              const kind = () => opt().kind.toLowerCase();
              const variant = () =>
                kind().includes("reject") || kind().includes("deny")
                  ? "destructive"
                  : kind().includes("allow")
                    ? "success"
                    : "secondary";
              return (
                <UiButton
                  variant={variant()}
                  size="lg"
                  class="flex-1 min-w-[110px]"
                  disabled={busy()}
                  onClick={() => decide(opt().option_id)}
                >
                  {opt().name}
                </UiButton>
              );
            }}
          </For>
          <UiButton
            variant="destructive"
            size="lg"
            disabled={busy()}
            onClick={() => decide(null)}
          >
            Deny
          </UiButton>
        </Show>
      </div>

      <div class="pt-0.5">
        <UiButton
          variant="outline"
          size="sm"
          class="w-full"
          onClick={() => props.onOpenChat(props.approval.session_id)}
        >
          Open Chat →
        </UiButton>
      </div>
    </div>
  );
}

export function ApprovalsTab(props: {
  approvals: PendingApproval[];
  sessions: SessionSummary[];
  onOpenChat: (sessionId: string) => void;
  onRefresh: () => void;
  onError: (msg: string) => void;
}) {
  const sessionMap = createMemo(() => {
    const m = new Map<string, SessionSummary>();
    for (const s of props.sessions) m.set(s.id, s);
    return m;
  });

  return (
    <div class="flex h-full min-h-0 flex-col">
      <header class="safe-top-header border-b border-border bg-card px-3.5 pb-3 shrink-0">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <h1 class="text-lg font-bold tracking-tight text-foreground">Approvals</h1>
            <Show when={props.approvals.length > 0}>
              <Badge variant="warning">{props.approvals.length}</Badge>
            </Show>
          </div>
          <UiButton variant="secondary" size="sm" onClick={() => props.onRefresh()}>
            ↻ Refresh
          </UiButton>
        </div>
      </header>

      <div class="flex-1 min-h-0 overflow-y-auto scroll-touch px-3.5 py-3 space-y-3">
        <Show
          when={props.approvals.length > 0}
          fallback={
            <div class="flex flex-col items-center justify-center gap-2 py-16 text-center">
              <div class="text-2xl">✓</div>
              <div class="text-sm font-semibold text-foreground">All caught up</div>
              <div class="max-w-xs text-xs text-muted-foreground">
                When an agent asks permission to run a shell command or edit files, it will appear
                here for 1-tap approval.
              </div>
            </div>
          }
        >
          <For each={props.approvals} keyed={(a) => a.request_id}>
            {(approval) => (
              <ApprovalInboxCard
                approval={approval()}
                session={sessionMap().get(approval().session_id)}
                onOpenChat={props.onOpenChat}
                onError={props.onError}
              />
            )}
          </For>
        </Show>
      </div>
    </div>
  );
}
