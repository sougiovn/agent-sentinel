import { For, Show, createMemo, createSignal } from "solid-js";
import { useToasts } from "../../app/toasts";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, UiButton, type ButtonVariant } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { PendingApproval } from "../../daemon/generated/protocol";
import { agentShortName, folderName, formatRelativeTime, stringifyCompact } from "../../lib/format";
import { approvalChoices, type ApprovalTone } from "./choices";

const TONE_VARIANT: Record<ApprovalTone, ButtonVariant> = {
  allow: "success",
  reject: "destructive",
  neutral: "secondary",
};

export function ApprovalCard(props: {
  approval: PendingApproval;
  hostId?: string;
  /** The inbox shows which session asks and links to it; the chat already knows. */
  onOpenSession?: (sessionId: string) => void;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [expanded, setExpanded] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const rawInput = createMemo(() => stringifyCompact(props.approval.raw_input));
  const choices = createMemo(() => approvalChoices(props.approval));
  const session = createMemo(
    () => daemon.stateFor(props.hostId).sessions.find((s) => s.id === props.approval.session_id) ?? null,
  );

  async function decide(optionId: string | null) {
    setBusy(true);
    try {
      await daemon
        .apiFor(props.hostId)
        .resolveApproval(props.approval.session_id, props.approval.request_id, { option_id: optionId });
      // Remove it now so the card can't be answered twice while its event is in flight.
      daemon.resolveApprovalLocally(props.approval.session_id, props.approval.request_id, optionId, props.hostId);
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      if (/approval request not found/i.test(text)) {
        // A stale card won the race; the daemon already resolved it.
        daemon.resolveApprovalLocally(props.approval.session_id, props.approval.request_id, optionId, props.hostId);
        return;
      }
      toasts.error(text);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      data-approval={props.approval.request_id}
      class="space-y-2.5 rounded-xl border border-accent-gold/55 bg-accent-gold-soft/45 p-3 shadow-sm"
    >
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-1.5">
            <Badge variant="warning">Approval needed</Badge>
            <Show when={props.onOpenSession ? session() : null}>
              {(s) => (
                <>
                  <Badge variant="default" class="font-mono">
                    {agentShortName(s().agent)}
                  </Badge>
                  <span class="truncate text-xs text-muted-foreground">{s().title || folderName(s().cwd)}</span>
                </>
              )}
            </Show>
          </div>
          <div class="mt-1 break-words text-sm font-semibold text-foreground">{props.approval.title}</div>
        </div>
        <span class="shrink-0 text-[11px] text-muted-foreground">{formatRelativeTime(props.approval.created_at_ms)}</span>
      </div>

      <Show when={rawInput().length > 0}>
        <div>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            class="cursor-pointer text-xs font-medium text-action active:opacity-75"
          >
            <span class="inline-flex items-center gap-1">
              <PhosphorIcon name={expanded() ? "caret-down" : "caret-right"} class="h-3 w-3" />
              {expanded() ? "Hide tool input" : "Inspect tool input"}
            </span>
          </button>
          <Show when={expanded()}>
            <pre class="mt-2 max-h-52 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border bg-code-surface p-2.5 font-mono text-[11px] text-foreground">
              {rawInput()}
            </pre>
          </Show>
        </div>
      </Show>

      <Show when={props.approval.options.length === 0}>
        <p class="text-[11px] text-muted-foreground">The agent offered no options, so this request can only be declined.</p>
      </Show>

      <div class="flex flex-wrap gap-2">
        <For each={choices()} keyed={(c) => c.key}>
          {(choice) => (
            <UiButton
              variant={TONE_VARIANT[choice().tone]}
              class="min-w-[100px] flex-1"
              disabled={busy()}
              onClick={() => decide(choice().optionId)}
            >
              {choice().label}
            </UiButton>
          )}
        </For>
      </div>

      <Show when={props.onOpenSession !== undefined}>
        <UiButton variant="outline" size="sm" class="w-full" onClick={() => props.onOpenSession?.(props.approval.session_id)}>
          Open chat <PhosphorIcon name="arrow-right" class="ml-1 inline h-3 w-3" />
        </UiButton>
      </Show>
    </div>
  );
}
