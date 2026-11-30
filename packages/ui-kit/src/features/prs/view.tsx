import { lazy } from "solid-js";
import { createRouteSelection } from "../../app/route-selection";
import type { ShellView } from "../../app/SentinelApp";
import { Deferred } from "../../components/Deferred";
import { usePrs } from "../../daemon/context";
import { useBreakpoint } from "../../hooks/useBreakpoint";

const PrsView = lazy(() => import("./PrsView"), { export: "PrsView" });

export function prsShellView(): ShellView {
  const selection = createRouteSelection("prs");
  const bp = useBreakpoint();
  const prs = usePrs();
  return {
    id: "prs",
    label: "PRs",
    icon: "⇄",
    badge: () => prs().reduce((acc, p) => acc + p.human_open, 0),
    onReselect: () => {
      if (selection.selected() && !bp.isWide()) selection.back();
    },
    render: () => (
      <Deferred>
        <PrsView selection={selection} />
      </Deferred>
    ),
  };
}
