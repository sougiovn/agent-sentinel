import { lazy } from "solid-js";
import { createRouteSelection } from "../../app/route-selection";
import type { ShellView } from "../../app/LeashApp";
import { Deferred } from "../../components/Deferred";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { useBreakpoint } from "../../hooks/useBreakpoint";

const ArtifactsView = lazy(() => import("./ArtifactsView"), { export: "ArtifactsView" });

export function artifactsShellView(): ShellView {
  const selection = createRouteSelection("artifacts");
  const bp = useBreakpoint();
  return {
    id: "artifacts",
    label: "Artifacts",
    icon: <PhosphorIcon name="file" class="h-4 w-4" />,
    onReselect: () => {
      if (selection.selected() && !bp.isWide()) selection.back();
    },
    render: () => (
      <Deferred>
        <ArtifactsView selection={selection} />
      </Deferred>
    ),
  };
}
