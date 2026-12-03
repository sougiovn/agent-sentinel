import { lazy } from "solid-js";
import { createRouteSelection } from "../../app/route-selection";
import type { ShellView } from "../../app/SentinelApp";
import { Deferred } from "../../components/Deferred";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { useBreakpoint } from "../../hooks/useBreakpoint";

const ReposView = lazy(() => import("./ReposView"), { export: "ReposView" });

export function reposShellView(): ShellView {
  const selection = createRouteSelection("repos");
  const bp = useBreakpoint();
  return {
    id: "repos",
    label: "Repos",
    icon: <PhosphorIcon name="folders" class="h-4 w-4" />,
    onReselect: () => {
      if (selection.selected() && !bp.isWide()) selection.back();
    },
    render: () => (
      <Deferred>
        <ReposView selection={selection} />
      </Deferred>
    ),
  };
}
