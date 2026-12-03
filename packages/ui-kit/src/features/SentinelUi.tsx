import { Show, createMemo } from "solid-js";
import { useNavigation } from "../app/navigation";
import { SentinelProviders, SentinelShell, type ShellView } from "../app/SentinelApp";
import { PhosphorIcon } from "../components/PhosphorIcon";
import { UiButton } from "../components/primitives";
import type { DaemonConnection } from "../daemon/connection";
import { useDaemon } from "../daemon/context";
import { useBreakpoint } from "../hooks/useBreakpoint";
import type { Platform } from "../platform";
import { agentsShellView } from "./agents/view";
import { approvalsShellView } from "./approvals/Approvals";
import { useNewSession } from "./context";
import { CommandPaletteProvider, PaletteButton } from "./palette/CommandPalette";
import { createCommandPalette } from "./palette/commands";
import { usePrPaletteCommands } from "./prs/commands";
import { prsShellView } from "./prs/view";
import { RemotesHostSwitcher, remotesShellView } from "./remotes/RemotesManager";
import { reposShellView } from "./repos/view";
import { routinesShellView } from "./routines/view";
import { SentinelFeatures } from "./SentinelFeatures";
import { sessionsShellView } from "./sessions/SessionsView";
import { settingsShellView } from "./settings/view";
import { useTerminalPaletteCommands } from "./terminal/commands";
import { useTerminalDrawer } from "./terminal/controller";
import { TerminalDrawer } from "./terminal/TerminalDrawer";
import { ticketsShellView } from "./tickets/view";

export interface SentinelUiProps {
  platform: Platform;
  /** Built from the platform when omitted. */
  connection?: DaemonConnection;
  /** Bottom tabs on narrow screens before the rest move into "More". */
  maxTabs?: number;
}

/**
 * Every view, in one order for both apps. "Hosts" is last: wide screens drop it, since they
 * switch hosts from the sidebar.
 */
export function sentinelShellViews(): ShellView[] {
  return [
    sessionsShellView(),
    approvalsShellView(),
    prsShellView(),
    ticketsShellView(),
    routinesShellView(),
    reposShellView(),
    agentsShellView(),
    settingsShellView(),
    remotesShellView(),
  ];
}

function HeaderActions() {
  const daemon = useDaemon();
  const nav = useNavigation();
  const drawer = useTerminalDrawer();
  const newSession = useNewSession();
  const approvals = () => daemon.approvalCount();
  return (
    <>
      <Show when={approvals() > 0}>
        <button
          type="button"
          data-header-approvals=""
          onClick={() => nav.navigate("approvals")}
          title="Open the approvals inbox"
          class="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/15 px-2.5 text-xs font-medium text-amber-300 transition-colors hover:bg-amber-500/25"
        >
          <span class="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" />
          <span>
            {approvals()} {approvals() === 1 ? "Approval" : "Approvals"}
          </span>
        </button>
      </Show>
      <PaletteButton />
      <UiButton variant="outline" size="sm" data-header-terminal="" onClick={() => drawer.toggle()}>
        {drawer.isOpen() ? "Hide Terminal" : "Terminal"} ({drawer.terminals().length})
      </UiButton>
      <UiButton variant="secondary" size="sm" onClick={() => void drawer.spawn()}>
        + Shell
      </UiButton>
      <UiButton variant="default" size="sm" onClick={() => newSession.open()}>
        + New Session
      </UiButton>
    </>
  );
}

function FeatureCommands() {
  useTerminalPaletteCommands();
  usePrPaletteCommands();
  return null;
}

function SentinelUiShell(props: { maxTabs?: number }) {
  const bp = useBreakpoint();
  const all = sentinelShellViews();
  const views = createMemo(() => (bp.isWide() ? all.filter((v) => v.id !== "remotes") : all));
  const palette = createCommandPalette();
  const newSession = useNewSession();
  // Narrow screens get no header bar: each view has its own, and "Hosts" sits under More, as do
  // the palette and new-session buttons the wide header carries.
  return (
    <CommandPaletteProvider views={views()} controller={palette}>
      <FeatureCommands />
      <SentinelShell
        views={views()}
        maxTabs={props.maxTabs}
        moreActions={[
          { id: "palette", label: "Commands", icon: <PhosphorIcon name="command" class="h-4 w-4" />, run: () => palette.open() },
          { id: "new-session", label: "New session", icon: <PhosphorIcon name="plus" class="h-4 w-4" />, run: () => newSession.open() },
        ]}
        actions={
          <Show when={bp.isWide()}>
            <HeaderActions />
          </Show>
        }
        hostSwitcher={
          <Show when={bp.isWide()}>
            <RemotesHostSwitcher class="w-full" />
          </Show>
        }
        renderMain={(content) => <TerminalDrawer>{content}</TerminalDrawer>}
      />
    </CommandPaletteProvider>
  );
}

/** The whole app: providers, features and the shell with every view. Each app passes its platform. */
export function SentinelUi(props: SentinelUiProps) {
  return (
    <SentinelProviders platform={props.platform} connection={props.connection}>
      <SentinelFeatures>
        <SentinelUiShell maxTabs={props.maxTabs} />
      </SentinelFeatures>
    </SentinelProviders>
  );
}
