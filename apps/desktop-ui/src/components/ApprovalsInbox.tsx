import { For, Show, createMemo, createSignal } from "solid-js";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/solid";
import { api } from "../lib/api";
import { agentDisplayName, formatRelativeTime } from "@sentinel/ui-kit/lib";
import type { PendingApproval, SessionSummary } from "@sentinel/ui-kit/daemon";
import { Badge, UiButton } from "./ui/primitives";

export function ApprovalsInbox(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  approvals: PendingApproval[];
  sessions: SessionSummary[];
  onJumpToSession: (sessionId: string) => void;
  onError: (msg: string) => void;
}) {
  const [resolvingIds, setResolvingIds] = createSignal<Record<string, boolean>>({});

  const sessionsById = createMemo(() => {
    const map = new Map<string, SessionSummary>();
    for (const s of props.sessions) {
      map.set(s.id, s);
    }
    return map;
  });

  async function handleResolve(
    sessionId: string,
    requestId: string,
    optionId: string | null,
  ) {
    setResolvingIds((prev) => ({ ...prev, [requestId]: true }));
    try {
      await api.resolveApproval(sessionId, requestId, { option_id: optionId });
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setResolvingIds((prev) => {
        const next = { ...prev };
        delete next[requestId];
        return next;
      });
    }
  }

  return (
    <Dialog open={props.open} onOpenChange={(o) => props.onOpenChange(o)}>
      <DialogBackdrop class="fixed inset-0 z-40 bg-black/70 backdrop-blur-xs" />
      <DialogContent class="fixed right-4 top-14 bottom-4 z-50 flex w-full max-w-xl flex-col rounded-lg border border-border bg-card shadow-2xl overflow-hidden">
        <div class="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div class="flex items-center gap-2">
            <DialogTitle class="text-sm font-semibold">Approvals Inbox</DialogTitle>
            <Badge variant={props.approvals.length > 0 ? "warning" : "success"}>
              {props.approvals.length} pending
            </Badge>
          </div>
          <DialogClose class="inline-flex h-7 items-center rounded-md border border-border px-2.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer">
            Close
          </DialogClose>
        </div>

        <DialogDescription class="shrink-0 border-b border-border/60 bg-muted/30 px-4 py-2 text-xs text-muted-foreground">
          Review and resolve pending tool permission requests across all active agent sessions.
        </DialogDescription>

        <div class="flex-1 space-y-3 overflow-y-auto p-4">
          <Show
            when={props.approvals.length > 0}
            fallback={
              <div class="flex h-48 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border p-6 text-center">
                <Badge variant="success">All clear</Badge>
                <p class="text-xs text-muted-foreground">
                  No pending permission requests across any session.
                </p>
              </div>
            }
          >
            <For each={props.approvals} keyed={(a) => a.request_id}>
              {(approval) => {
                const session = createMemo(() => sessionsById().get(approval().session_id) ?? null);
                const isBusy = createMemo(() => Boolean(resolvingIds()[approval().request_id]));

                return (
                  <div class="rounded-lg border border-amber-500/35 bg-amber-500/5 p-3.5 space-y-2.5">
                    <div class="flex flex-wrap items-start justify-between gap-2">
                      <div class="min-w-0 flex-1 space-y-1">
                        <div class="flex flex-wrap items-center gap-1.5">
                          <Badge variant="warning">approval</Badge>
                          <Show
                            when={session()}
                            fallback={
                              <span class="font-mono text-[11px] text-muted-foreground">
                                {approval().session_id}
                              </span>
                            }
                          >
                            {(sess) => (
                              <>
                                <span class="truncate text-xs font-medium text-foreground">
                                  {sess().title}
                                </span>
                                <Badge variant="secondary">
                                  {agentDisplayName(sess().agent)}
                                </Badge>
                              </>
                            )}
                          </Show>
                          <span class="text-[10px] text-muted-foreground">
                            · {formatRelativeTime(approval().created_at_ms)}
                          </span>
                        </div>
                        <div class="text-xs font-semibold text-amber-200">
                          {approval().title}
                        </div>
                      </div>

                      <UiButton
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          props.onJumpToSession(approval().session_id);
                          props.onOpenChange(false);
                        }}
                      >
                        Jump to Session
                      </UiButton>
                    </div>

                    <Show when={approval().raw_input}>
                      <pre class="max-h-36 overflow-auto rounded-md border border-border/70 bg-background/80 p-2 font-mono text-[11px] text-muted-foreground">
                        {JSON.stringify(approval().raw_input, null, 2)}
                      </pre>
                    </Show>

                    <div class="flex flex-wrap items-center gap-1.5 pt-0.5">
                      <For each={approval().options}>
                        {(opt) => (
                          <UiButton
                            size="sm"
                            variant={opt.kind.includes("allow") ? "default" : "secondary"}
                            disabled={isBusy()}
                            onClick={() =>
                              void handleResolve(
                                approval().session_id,
                                approval().request_id,
                                opt.option_id,
                              )
                            }
                          >
                            {opt.name}
                          </UiButton>
                        )}
                      </For>
                      <UiButton
                        size="sm"
                        variant="destructive"
                        disabled={isBusy()}
                        onClick={() =>
                          void handleResolve(
                            approval().session_id,
                            approval().request_id,
                            null,
                          )
                        }
                      >
                        Deny
                      </UiButton>
                    </div>
                  </div>
                );
              }}
            </For>
          </Show>
        </div>
      </DialogContent>
    </Dialog>
  );
}
