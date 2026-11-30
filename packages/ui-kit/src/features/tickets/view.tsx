import { lazy } from "solid-js";
import { createRouteSelection } from "../../app/route-selection";
import type { ShellView } from "../../app/SentinelApp";
import { Deferred } from "../../components/Deferred";
import { useBreakpoint } from "../../hooks/useBreakpoint";

const TicketsView = lazy(() => import("./TicketsView"), { export: "TicketsView" });

export function ticketsShellView(): ShellView {
  const selection = createRouteSelection("tickets");
  const bp = useBreakpoint();
  return {
    id: "tickets",
    label: "Tickets",
    icon: "▤",
    onReselect: () => {
      if (selection.selected() && !bp.isWide()) selection.back();
    },
    render: () => (
      <Deferred>
        <TicketsView selection={selection} />
      </Deferred>
    ),
  };
}
