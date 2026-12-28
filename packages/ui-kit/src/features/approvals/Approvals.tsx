import { For, Show, createMemo } from "solid-js";
import { useNavigation } from "../../app/navigation";
import type { ShellView } from "../../app/LeashApp";
import { HostSection } from "../../components/HostSection";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Overlay } from "../../components/Overlay";
import { Badge, UiButton } from "../../components/primitives";
import { useApprovals, useDaemon } from "../../daemon/context";
import { ElicitationCard } from "../elicitations/ElicitationCard";
import { ApprovalCard } from "./ApprovalCard";

/** Every pending approval and question across sessions and connected hosts, oldest first. */
export function ApprovalsList(props: { onOpenSession?: (sessionId: string) => void }) {
  const daemon = useDaemon();
  const approvals = useApprovals();
  const nav = useNavigation();
  const openSession = (hostId: string, id: string) => {
    props.onOpenSession?.(id);
    nav.select({ kind: "session", id, hostId });
  };

  const hostsWithItems = createMemo(() => {
    const allA = approvals.all();
    const allE = approvals.elicitations();
    return daemon
      .hosts()
      .map((host) => ({
        host,
        elicitations: allE.filter((e) => e.hostId === host.id),
        approvals: allA.filter((a) => a.hostId === host.id),
      }))
      .filter((entry) => entry.elicitations.length > 0 || entry.approvals.length > 0);
  });

  return (
    <Show
      when={approvals.all().length > 0 || approvals.elicitations().length > 0}
      fallback={
        <div data-approvals-empty="" class="flex flex-col items-center justify-center gap-2 py-16 text-center">
          <PhosphorIcon name="seal-check" class="h-7 w-7 text-status-running" />
          <div class="text-sm font-semibold text-foreground">All caught up</div>
          <div class="max-w-xs text-xs text-muted-foreground">
            When an agent asks permission to run a shell command or edit files, or needs an answer, it shows up here.
          </div>
        </div>
      }
    >
      <div class="space-y-4">
        <For each={hostsWithItems()} keyed={(entry) => entry.host.id}>
          {(entry) => (
            <HostSection
              view="approvals"
              host={entry().host}
              count={entry().elicitations.length + entry().approvals.length}
              bare={!daemon.hasRemotes()}
              bodyClass="space-y-3"
            >
              <For each={entry().elicitations} keyed={(e) => e.request_id}>
                {(elicitation) => (
                  <ElicitationCard
                    elicitation={elicitation()}
                    hostId={entry().host.id}
                    onOpenSession={(id) => openSession(entry().host.id, id)}
                  />
                )}
              </For>
              <For each={entry().approvals} keyed={(a) => a.request_id}>
                {(approval) => (
                  <ApprovalCard
                    approval={approval()}
                    hostId={entry().host.id}
                    onOpenSession={(id) => openSession(entry().host.id, id)}
                  />
                )}
              </For>
            </HostSection>
          )}
        </For>
      </div>
    </Show>
  );
}

export function ApprovalsView() {
  const daemon = useDaemon();
  const approvals = useApprovals();
  return (
    <div data-view-root="approvals" class="flex h-full min-h-0 flex-col">
      <header class="safe-top-header shrink-0 border-b border-border bg-card px-3.5 pb-3 pointer-fine:pb-2.5">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <h1 class="text-lg font-bold tracking-tight text-foreground pointer-fine:text-sm">Approvals</h1>
            <Show when={approvals.count() > 0}>
              <Badge variant="warning">{approvals.count()}</Badge>
            </Show>
          </div>
          <UiButton variant="secondary" size="sm" onClick={() => void daemon.refreshAll()}>
            <PhosphorIcon name="arrows-clockwise" class="h-3.5 w-3.5" /> Refresh
          </UiButton>
        </div>
      </header>
      <div class="scroll-touch min-h-0 flex-1 overflow-y-auto px-3.5 py-3">
        <div class="mx-auto max-w-2xl">
          <ApprovalsList />
        </div>
      </div>
    </div>
  );
}

/** The inbox as a dialog (wide) or sheet (narrow), e.g. from a header button. */
export function ApprovalsOverlay(props: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const approvals = useApprovals();
  return (
    <Overlay
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={`Approvals (${approvals.count()})`}
      description="Resolve pending tool permission requests and agent questions across every session."
      size="lg"
      tall
    >
      <ApprovalsList onOpenSession={() => props.onOpenChange(false)} />
    </Overlay>
  );
}

export function approvalsShellView(): ShellView {
  const approvals = useApprovals();
  return {
    id: "approvals",
    label: "Approvals",
    icon: <PhosphorIcon name="seal-check" class="h-4 w-4" />,
    badge: approvals.count,
    render: () => <ApprovalsView />,
  };
}
