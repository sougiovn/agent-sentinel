import { lazy } from "solid-js";
import { createRouteSelection } from "../../app/route-selection";
import type { ShellView } from "../../app/LeashApp";
import { Deferred } from "../../components/Deferred";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { useDaemon, useProjects } from "../../daemon/context";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { ProjectBreadcrumb } from "./ProjectBreadcrumb";
import { createProjectHeaderController } from "./projectHeader";

const ProjectsView = lazy(() => import("./ProjectsView"), { export: "ProjectsView" });

export function projectsShellView(): ShellView {
  const selection = createRouteSelection("projects");
  const daemon = useDaemon();
  const header = createProjectHeaderController(selection, daemon);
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
    breadcrumb: () => <ProjectBreadcrumb selection={selection} controller={header} />,
    render: () => (
      <Deferred>
        <ProjectsView selection={selection} header={header} />
      </Deferred>
    ),
  };
}
