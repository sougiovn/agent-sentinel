import { lazy } from "solid-js";
import { createRouteSelection } from "../../app/route-selection";
import type { ShellView } from "../../app/SentinelApp";
import { Deferred } from "../../components/Deferred";
import { useRoutines } from "../../daemon/context";
import { useBreakpoint } from "../../hooks/useBreakpoint";

const RoutinesView = lazy(() => import("./RoutinesView"), { export: "RoutinesView" });

export function routinesShellView(): ShellView {
  const selection = createRouteSelection("routines");
  const bp = useBreakpoint();
  const routines = useRoutines();
  return {
    id: "routines",
    label: "Routines",
    icon: "⏱",
    badge: () => routines().filter((r) => !r.valid).length,
    badgeTone: "destructive",
    onReselect: () => {
      if (selection.selected() && !bp.isWide()) selection.back();
    },
    render: () => (
      <Deferred>
        <RoutinesView selection={selection} />
      </Deferred>
    ),
  };
}
