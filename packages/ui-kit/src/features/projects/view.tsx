import { lazy } from "solid-js";
import { createRouteSelection } from "../../app/route-selection";
import type { ShellView } from "../../app/LeashApp";
import { Deferred } from "../../components/Deferred";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { useProjects } from "../../daemon/context";
import { useBreakpoint } from "../../hooks/useBreakpoint";

const ProjectsView = lazy(() => import("./ProjectsView"), { export: "ProjectsView" });

export function projectsShellView(): ShellView {
  const selection = createRouteSelection("projects");
  const bp = useBreakpoint();
  const projects = useProjects();
  return {
    id: "projects",
    label: "Projects",
    icon: <PhosphorIcon name="kanban" class="h-4 w-4" />,
    badge: () => projects().filter((p) => p.status === "open").reduce((acc, p) => acc + p.attention_count, 0),
    badgeTone: "warning",
    onReselect: () => {
      if (selection.selected() && !bp.isWide()) selection.back();
    },
    render: () => (
      <Deferred>
        <ProjectsView selection={selection} />
      </Deferred>
    ),
  };
}
