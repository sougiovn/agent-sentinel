import { lazy } from "solid-js";
import type { ShellView } from "../../app/SentinelApp";
import { Deferred } from "../../components/Deferred";
import { PhosphorIcon } from "../../components/PhosphorIcon";

const AgentsView = lazy(() => import("./AgentsView"), { export: "AgentsView" });

export function agentsShellView(): ShellView {
  return {
    id: "agents",
    label: "Agents & Mux",
    icon: <PhosphorIcon name="robot" class="h-4 w-4" />,
    render: () => (
      <Deferred>
        <AgentsView />
      </Deferred>
    ),
  };
}
