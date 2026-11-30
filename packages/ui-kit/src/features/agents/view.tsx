import { lazy } from "solid-js";
import type { ShellView } from "../../app/SentinelApp";
import { Deferred } from "../../components/Deferred";

const AgentsView = lazy(() => import("./AgentsView"), { export: "AgentsView" });

export function agentsShellView(): ShellView {
  return {
    id: "agents",
    label: "Agents & Mux",
    icon: "◉",
    render: () => (
      <Deferred>
        <AgentsView />
      </Deferred>
    ),
  };
}
