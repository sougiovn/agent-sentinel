import { lazy } from "solid-js";
import type { ShellView } from "../../app/SentinelApp";
import { Deferred } from "../../components/Deferred";
import { useDaemon } from "../../daemon/context";

const SettingsView = lazy(() => import("./SettingsView"), { export: "SettingsView" });

export function settingsShellView(): ShellView {
  const daemon = useDaemon();
  return {
    id: "settings",
    label: "Settings",
    icon: "⚙",
    badge: () => (daemon.state.status?.config_error ? 1 : 0),
    badgeTone: "destructive",
    render: () => (
      <Deferred>
        <SettingsView />
      </Deferred>
    ),
  };
}
