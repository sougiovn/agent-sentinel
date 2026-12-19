import { lazy } from "solid-js";
import type { ShellView } from "../../app/LeashApp";
import { Deferred } from "../../components/Deferred";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { useTerminalController } from "./controller";

const TerminalsView = lazy(() => import("./TerminalsView"), { export: "TerminalsView" });

export function terminalsShellView(): ShellView {
  const terminals = useTerminalController();
  const bp = useBreakpoint();
  return {
    id: "terminals",
    label: "Terminals",
    icon: <PhosphorIcon name="terminal-window" class="h-4 w-4" />,
    badge: () => terminals.terminals().length,
    badgeTone: "muted",
    onReselect: () => {
      if (terminals.selectedId() && !bp.isWide()) terminals.back();
    },
    render: () => (
      <Deferred>
        <TerminalsView />
      </Deferred>
    ),
  };
}
