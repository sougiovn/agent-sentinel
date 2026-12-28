import { Show, createMemo, onCleanup } from "solid-js";
import { useNavigation } from "../app/navigation";
import { LeashProviders, LeashShell, type ShellView } from "../app/LeashApp";
import { useTheme } from "../app/theme";
import { useShellChrome } from "../components/chrome";
import { Kbd } from "../components/Kbd";
import { PhosphorIcon } from "../components/PhosphorIcon";
import { RailTooltip } from "../components/RailTooltip";
import type { DaemonConnection } from "../daemon/connection";
import { useDaemon } from "../daemon/context";
import { useBreakpoint } from "../hooks/useBreakpoint";
import { useHotkeys } from "../hooks/useHotkeys";
import { isApplePlatform } from "../lib/device";
import type { Platform } from "../platform";
import { approvalsShellView } from "./approvals/Approvals";
import { useArtifactsPaletteCommands } from "./artifacts/palette";
import { artifactsShellView } from "./artifacts/view";
import { useNewSession, useSettings } from "./context";
import { CommandPaletteProvider } from "./palette/CommandPalette";
import { createCommandPalette, useCommandPalette, usePaletteCommands } from "./palette/commands";
import { usePrPaletteCommands } from "./prs/commands";
import { projectsShellView } from "./projects/view";
import { prsShellView } from "./prs/view";
import { RemotesHostSwitcher, remotesShellView } from "./remotes/RemotesManager";
import { reposShellView } from "./repos/view";
import { routinesShellView } from "./routines/view";
import { LeashFeatures } from "./LeashFeatures";
import { HeaderBreadcrumb } from "./HeaderBreadcrumb";
import { sessionsShellView } from "./sessions/SessionsView";
import { SETTINGS_TABS, type SettingsTabId } from "./settings/fields";
import { settingsShellView } from "./settings/view";
import { useTerminalPaletteCommands } from "./terminal/commands";
import { terminalsShellView } from "./terminal/view";

export interface LeashUiProps {
  platform: Platform;
  /** Built from the platform when omitted. */
  connection?: DaemonConnection;
  /** Bottom tabs on narrow screens before the rest move into "More". */
  maxTabs?: number;
}

/**
 * Every view, in one order for both apps. Wide screens drop "Settings" (opened as an overlay
 * dialog from the sidebar footer / Cmd+,) and "Hosts" (switched from the sidebar host switcher).
 */
export function leashShellViews(): ShellView[] {
  return [
    sessionsShellView(),
    projectsShellView(),
    approvalsShellView(),
    prsShellView(),
    routinesShellView(),
    reposShellView(),
    artifactsShellView(),
    terminalsShellView(),
    settingsShellView(),
    remotesShellView(),
  ];
}

function SidebarSearchButton() {
  const palette = useCommandPalette();
  const chrome = useShellChrome();
  const collapsed = () => chrome?.sidebarCollapsed() ?? false;
  const shortcut = isApplePlatform() ? "⌘K" : "Ctrl+K";
  return (
    <Show when={palette}>
      {(p) => (
        <RailTooltip label="Search" enabled={collapsed()}>
          <button
            type="button"
            data-palette-button=""
            data-search-trigger=""
            onClick={() => p().open()}
            title={collapsed() ? undefined : `Search (${shortcut})`}
            aria-label={collapsed() ? "Search" : undefined}
            class={[
              "relative flex h-9 w-full cursor-pointer items-center overflow-hidden rounded-md px-0 text-left text-xs font-medium transition-colors",
              p().isOpen()
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            ].join(" ")}
          >
            <span class="flex w-10 shrink-0 items-center justify-center text-sm leading-none">
              <PhosphorIcon name="magnifying-glass" class="h-4 w-4" />
            </span>
            <span
              aria-hidden={collapsed() ? "true" : undefined}
              class={[
                "flex min-w-0 flex-1 items-center gap-2 pr-2.5 whitespace-nowrap transition-[opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]",
                collapsed() ? "pointer-events-none -translate-x-1 opacity-0" : "translate-x-0 opacity-100",
              ].join(" ")}
            >
              <span class="min-w-0 flex-1 truncate">Search</span>
              <Kbd class="h-4 min-w-0 px-1 text-[10px]">{shortcut}</Kbd>
            </span>
          </button>
        </RailTooltip>
      )}
    </Show>
  );
}

function SidebarSettingsButton() {
  const daemon = useDaemon();
  const settings = useSettings();
  const chrome = useShellChrome();
  const hasError = () =>
    daemon.hosts().some((h) => Boolean(daemon.stateFor(h.id).status?.config_error));
  const collapsed = () => chrome?.sidebarCollapsed() ?? false;
  return (
    <RailTooltip label="Settings" enabled={collapsed()}>
      <button
        type="button"
        data-settings-trigger=""
        onClick={() => settings.open()}
        title={collapsed() ? undefined : "Settings"}
        aria-label={collapsed() ? "Settings" : undefined}
        class={[
          "relative flex h-9 w-full cursor-pointer items-center overflow-hidden rounded-md px-0 text-left text-xs font-medium transition-colors",
          settings.isOpen()
            ? "bg-accent text-foreground"
            : "text-muted-foreground hover:bg-muted hover:text-foreground",
        ].join(" ")}
      >
        <span class="flex w-10 shrink-0 items-center justify-center text-sm leading-none">
          <PhosphorIcon name="gear-six" class="h-4 w-4" />
        </span>
        <span
          aria-hidden={collapsed() ? "true" : undefined}
          class={[
            "flex min-w-0 flex-1 items-center gap-2 pr-2.5 whitespace-nowrap transition-[opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]",
            collapsed() ? "pointer-events-none -translate-x-1 opacity-0" : "translate-x-0 opacity-100",
          ].join(" ")}
        >
          <span class="min-w-0 flex-1 truncate">Settings</span>
          <Show when={hasError()}>
            <span class="rounded bg-status-error px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none text-white">
              1
            </span>
          </Show>
        </span>
        <Show when={hasError()}>
          <span
            aria-hidden={!collapsed() ? "true" : undefined}
            class={[
              "pointer-events-none absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-status-error transition-opacity duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]",
              collapsed() ? "opacity-100" : "opacity-0",
            ].join(" ")}
          />
        </Show>
      </button>
    </RailTooltip>
  );
}

function useSettingsWiring() {
  const bp = useBreakpoint();
  const nav = useNavigation();
  const daemon = useDaemon();
  const settings = useSettings();
  const chrome = useShellChrome();
  const theme = useTheme();

  useHotkeys([
    {
      combo: "mod+,",
      allowInEditable: true,
      handler: () => {
        if (bp.isWide()) settings.toggle();
        else nav.navigate("settings");
      },
    },
  ]);

  const unsub = nav.onDeepLink((link) => {
    if (link.kind === "view" && link.view === "settings" && bp.isWide()) {
      const requested = link.rest[0] as SettingsTabId | undefined;
      const tab = requested && SETTINGS_TABS.some((t) => t.id === requested) ? requested : undefined;
      settings.open(tab);
      return true;
    }
    return false;
  });
  onCleanup(unsub);

  usePaletteCommands(() => {
    const themeCmds = [
      {
        id: "action:theme-system",
        group: "Appearance",
        title: "Theme: System",
        subtitle: "Follow macOS / iOS appearance",
        badge: theme.preference() === "system" ? "active" : undefined,
        badgeVariant: "info" as const,
        keywords: "theme appearance system auto light dark sable black-and-tan",
        run: () => theme.setPreference("system"),
      },
      {
        id: "action:theme-light",
        group: "Appearance",
        title: "Theme: Light (Sable)",
        subtitle: "Warm parchment light theme",
        badge: theme.preference() === "light" ? "active" : undefined,
        badgeVariant: "info" as const,
        keywords: "theme appearance light sable parchment",
        run: () => theme.setPreference("light"),
      },
      {
        id: "action:theme-dark",
        group: "Appearance",
        title: "Theme: Dark (Black-and-Tan)",
        subtitle: "Obsidian dark theme",
        badge: theme.preference() === "dark" ? "active" : undefined,
        badgeVariant: "info" as const,
        keywords: "theme appearance dark black-and-tan obsidian",
        run: () => theme.setPreference("dark"),
      },
    ];
    if (!bp.isWide()) return themeCmds;
    const list: Array<{
      id: string;
      group: string;
      title: string;
      subtitle: string;
      badge?: string;
      badgeVariant?: "destructive" | "info";
      keywords: string;
      run: () => void;
    }> = [
      ...themeCmds,
      {
        id: "view:settings",
        group: "Views",
        title: "Settings",
        subtitle: "Open settings",
        badge: daemon.hosts().some((h) => Boolean(daemon.stateFor(h.id).status?.config_error))
          ? "error"
          : undefined,
        badgeVariant: "destructive" as const,
        keywords: "settings config preferences presets remotes agents json shortcuts",
        run: () => settings.open(),
      },
    ];
    if (chrome) {
      list.push({
        id: "action:toggle-sidebar",
        group: "Views",
        title: chrome.sidebarCollapsed() ? "Expand sidebar" : "Collapse sidebar",
        subtitle: "Toggle left navigation rail",
        badge: undefined,
        badgeVariant: "destructive" as const,
        keywords: "sidebar menu collapse expand rail navigation",
        run: () => chrome.toggleSidebar(),
      });
      const railId = chrome.activeListRail();
      if (railId) {
        list.push({
          id: "action:toggle-list-rail",
          group: "Views",
          title: chrome.listRailCollapsed(railId) ? "Expand list panel" : "Collapse list panel",
          subtitle: `Toggle ${railId} list rail`,
          badge: undefined,
          badgeVariant: "destructive" as const,
          keywords: `list rail sidebar panel collapse expand ${railId}`,
          run: () => chrome.toggleListRail(railId),
        });
      }
    }
    return list;
  });
}

function FeatureCommands() {
  useTerminalPaletteCommands();
  usePrPaletteCommands();
  useArtifactsPaletteCommands();
  useSettingsWiring();
  return null;
}

function LeashUiShell(props: { maxTabs?: number }) {
  const bp = useBreakpoint();
  const all = leashShellViews();
  const views = createMemo(() =>
    bp.isWide() ? all.filter((v) => v.id !== "remotes" && v.id !== "settings") : all,
  );
  const palette = createCommandPalette();
  const newSession = useNewSession();
  // Narrow screens get no header bar: each view has its own, and "Settings" and "Hosts" sit
  // under More, as do the palette and new-session buttons the wide header carries.
  return (
    <CommandPaletteProvider views={views()} controller={palette}>
      <FeatureCommands />
      <LeashShell
        views={views()}
        maxTabs={props.maxTabs}
        moreActions={[
          { id: "palette", label: "Commands", icon: <PhosphorIcon name="command" class="h-4 w-4" />, run: () => palette.open() },
          { id: "new-session", label: "New session", icon: <PhosphorIcon name="plus" class="h-4 w-4" />, run: () => newSession.open() },
        ]}
        headerLeft={
          <Show when={bp.isWide()}>
            <HeaderBreadcrumb views={views()} />
          </Show>
        }
        sidebarHeader={
          <Show when={bp.isWide()}>
            <SidebarSearchButton />
          </Show>
        }
        sidebarFooter={
          <Show when={bp.isWide()}>
            <SidebarSettingsButton />
          </Show>
        }
        hostSwitcher={
          <Show when={bp.isWide()}>
            <RemotesHostSwitcher class="w-full" />
          </Show>
        }
      />
    </CommandPaletteProvider>
  );
}

/** The whole app: providers, features and the shell with every view. Each app passes its platform. */
export function LeashUi(props: LeashUiProps) {
  return (
    <LeashProviders platform={props.platform} connection={props.connection}>
      <LeashFeatures>
        <LeashUiShell maxTabs={props.maxTabs} />
      </LeashFeatures>
    </LeashProviders>
  );
}
