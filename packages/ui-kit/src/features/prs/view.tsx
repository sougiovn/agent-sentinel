import { lazy } from "solid-js";
import { createRouteSelection } from "../../app/route-selection";
import type { ShellView } from "../../app/LeashApp";
import { Deferred } from "../../components/Deferred";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { usePrs } from "../../daemon/context";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { isPrActive } from "./grouping";

const PrsView = lazy(() => import("./PrsView"), { export: "PrsView" });

export function prsShellView(): ShellView {
  const selection = createRouteSelection("prs");
  const bp = useBreakpoint();
  const prs = usePrs();
  return {
    id: "prs",
    label: "PRs",
    icon: <PhosphorIcon name="git-pull-request" class="h-4 w-4" />,
    badge: () => prs().filter(isPrActive).reduce((acc, p) => acc + p.human_open, 0),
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
