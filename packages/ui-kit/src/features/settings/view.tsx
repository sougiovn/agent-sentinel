import { lazy } from "solid-js";
import type { ShellView } from "../../app/SentinelApp";
import { Deferred } from "../../components/Deferred";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { useDaemon } from "../../daemon/context";

const SettingsView = lazy(() => import("./SettingsView"), { export: "SettingsView" });

export function settingsShellView(): ShellView {
  const daemon = useDaemon();
  return {
    id: "settings",
    label: "Settings",
    icon: <PhosphorIcon name="gear-six" class="h-4 w-4" />,
    badge: () => (daemon.state.status?.config_error ? 1 : 0),
    badgeTone: "destructive",
    render: () => (
      <Deferred>
        <SettingsView />
      </Deferred>
    ),
  };
}
