import { For, Show, children, createMemo, createSignal, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";
import type { DaemonConnection } from "../daemon/connection";
import { DaemonProvider, useDaemon } from "../daemon/context";
import type { DaemonNotification } from "../daemon/store";
import { BottomSheet } from "../components/BottomSheet";
import { PhosphorIcon } from "../components/PhosphorIcon";
import { ShellChromeContext, createShellChrome } from "../components/chrome";
import { useBreakpoint } from "../hooks/useBreakpoint";
import { useVisualViewport } from "../hooks/useVisualViewport";
import { PlatformProvider, type Platform } from "../platform";
import { visibleChatSession } from "./chat-focus";
import { notificationTarget } from "./deep-link";
import { ConnectionBadge, OfflineBanner, ProtocolBanner } from "./indicators";
import { NavigationContext, createNavigation, useNavigation, type Navigation } from "./navigation";
import { AuthScreen, DaemonGate } from "./screens";
import { ToastList } from "./ToastList";
import { ToastContext, createToasts } from "./toasts";

export type BadgeTone = "warning" | "destructive" | "muted";

export interface ShellView {
  id: string;
  label: string;
  /** A glyph or element; shown in the bottom tabs and the sidebar. */
  icon: JSX.Element;
  render: () => JSX.Element;
  /** A count to badge the nav item with; hidden at 0. */
  badge?: () => number;
  badgeTone?: BadgeTone;
  /** Tapping the active item again, e.g. to pop back to a list. */
  onReselect?: () => void;
}

export interface SentinelProvidersProps {
  platform: Platform;
  /** The app's module-level connection; built from the platform when omitted. */
  connection?: DaemonConnection;
  children?: JSX.Element;
}

/**
 * A notification about the session or room the sessions view already has open needs no toast:
 * the change is on screen. Another view (or another target) still gets one.
 */
function notificationIsOnScreen(n: DaemonNotification, navigation: Navigation): boolean {
  return untrack(() => {
    if (navigation.view() !== "sessions") return false;
    const selection = navigation.selection();
    const target = notificationTarget(n);
    if (!selection || !target) return false;
    if (target.kind === "session") {
      const open = selection.kind === "session" && selection.id === target.sessionId;
      if (!open) return false;
      // Task completion is shown in the chat strip. A toast is still useful on the Diff or
      // Terminal segment, where that strip is not visible.
      if (n.event === "todosCompleted") return visibleChatSession() === target.sessionId;
      return true;
    }
    if (target.kind === "room") return selection.kind === "room" && selection.id === target.roomId;
    return false;
  });
}

/**
 * Platform, toasts, navigation and the daemon store. Children render once the local daemon's
 * address is known; anything under here can use the hooks.
 */
export function SentinelProviders(props: SentinelProvidersProps) {
  const toasts = createToasts();
  const navigation = createNavigation(props.platform);
  return (
    <PlatformProvider value={props.platform}>
      <ToastContext value={toasts}>
        <NavigationContext value={navigation}>
          <DaemonProvider
            connection={props.connection}
            onError={toasts.error}
            onNotification={(n) => {
              if (notificationIsOnScreen(n, navigation)) return;
              toasts.push({
                tag: n.event,
                title: n.title,
                body: n.body,
                link: notificationTarget(n),
              });
            }}
          >
            <DaemonGate>{props.children}</DaemonGate>
          </DaemonProvider>
        </NavigationContext>
      </ToastContext>
    </PlatformProvider>
  );
}

export interface MoreAction {
  id: string;
  label: string;
  icon: JSX.Element;
  run: () => void;
}

export interface SentinelShellProps {
  views: ShellView[];
  /** Header buttons (top bar on wide screens, compact header on narrow ones). */
  actions?: JSX.Element;
  /** e.g. `<HostSwitcherButton>`: bottom of the sidebar, or the narrow header. */
  hostSwitcher?: JSX.Element;
  /** Wraps the active view, e.g. to put a terminal drawer under it. */
  renderMain?: (content: JSX.Element) => JSX.Element;
  /** The app's own full-screen layer covers the shell (hides it from assistive tech, blocks input). */
  obscured?: boolean;
  /** The element under `children`, for parallax while a pushed layer is swiped away. */
  baseRef?: (el: HTMLDivElement) => void;
  /** Bottom tabs before the rest move into "More". */
  maxTabs?: number;
  /**
   * Buttons at the top of the narrow "More" sheet, for what wide screens reach from the header
   * (narrow screens have no shell header, since each view pads its own for the safe area).
   */
  moreActions?: MoreAction[];
  /** Layers over the shell: pushed screens, sheets, dialogs. */
  children?: JSX.Element;
}

const BADGE_TONES: Record<BadgeTone, string> = {
  warning: "bg-amber-500 text-zinc-950",
  destructive: "bg-red-500 text-white",
  muted: "bg-secondary text-muted-foreground",
};

function badgeText(n: number): string {
  return n > 99 ? "99+" : String(n);
}

function SidebarItem(props: { view: ShellView; active: boolean; onSelect: () => void }) {
  const count = () => props.view.badge?.() ?? 0;
  return (
    <button
      type="button"
      data-view={props.view.id}
      aria-current={props.active ? "page" : undefined}
      onClick={() => props.onSelect()}
      class={[
        "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium transition-colors cursor-pointer",
        props.active ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground",
      ].join(" ")}
    >
      <span class="w-4 shrink-0 text-center text-sm leading-none">{props.view.icon}</span>
      <span class="min-w-0 flex-1 truncate">{props.view.label}</span>
      <Show when={count() > 0}>
        <span
          class={[
            "rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none",
            BADGE_TONES[props.view.badgeTone ?? "warning"],
          ].join(" ")}
        >
          {badgeText(count())}
        </span>
      </Show>
    </button>
  );
}

function TabItem(props: {
  id: string;
  label: string;
  icon: JSX.Element;
  active: boolean;
  count: number;
  tone?: BadgeTone;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      data-view={props.id}
      aria-current={props.active ? "page" : undefined}
      onClick={() => props.onSelect()}
      class={[
        "relative flex flex-col items-center justify-center gap-0.5 py-2.5 text-[11px] font-medium transition-colors select-none touch-manipulation",
        props.active ? "text-foreground" : "text-muted-foreground",
      ].join(" ")}
    >
      <span class={["relative text-base leading-none", props.active ? "text-emerald-400" : ""].join(" ")}>
        {props.icon}
        <Show when={props.count > 0}>
          <span
            class={[
              "absolute -top-1.5 -right-3 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-bold",
              BADGE_TONES[props.tone ?? "warning"],
            ].join(" ")}
          >
            {badgeText(props.count)}
          </span>
        </Show>
      </span>
      <span class="max-w-full truncate px-1">{props.label}</span>
    </button>
  );
}

/**
 * Sidebar + main area on wide screens; bottom tabs (overflowing into "More") on narrow ones.
 * Also owns the protocol banner, connection indicator, toasts and the auth screen.
 */
export function SentinelShell(props: SentinelShellProps) {
  useVisualViewport();
  const bp = useBreakpoint();
  const nav = useNavigation();
  const daemon = useDaemon();
  const [moreOpen, setMoreOpen] = createSignal(false);
  const chrome = createShellChrome();
  // Resolved once: reading a JSX prop creates its elements again, and these are read in a
  // condition and again in the markup.
  const actions = children(() => props.actions);
  const hostSwitcher = children(() => props.hostSwitcher);

  const views = createMemo(() => props.views);
  const activeId = createMemo(() => {
    const list = views();
    const requested = nav.view();
    return list.some((v) => v.id === requested) ? requested : (list[0]?.id ?? null);
  });
  const maxTabs = () => Math.max(2, props.maxTabs ?? 5);
  const tabs = createMemo(() => (views().length <= maxTabs() ? views() : views().slice(0, maxTabs() - 1)));
  const overflow = createMemo(() => (views().length <= maxTabs() ? [] : views().slice(maxTabs() - 1)));
  const overflowCount = () => overflow().reduce((acc, v) => acc + (v.badge?.() ?? 0), 0);
  const moreActions = () => props.moreActions ?? [];
  const hasMore = () => overflow().length > 0 || moreActions().length > 0;

  const select = (view: ShellView) => {
    if (activeId() === view.id) view.onReselect?.();
    nav.navigate(view.id);
  };

  const main = () => {
    const content = (
      <Show when={activeId()} keyed>
        {(id: string) => untrack(() => views().find((v) => v.id === id)?.render())}
      </Show>
    );
    return props.renderMain ? props.renderMain(content) : content;
  };

  const wide = () => (
    <div data-layout="wide" class="flex min-h-0 flex-1">
      <aside data-nav="sidebar" class="flex w-52 shrink-0 flex-col border-r border-border bg-card">
        <div class="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
          <div class="flex h-6 w-6 items-center justify-center rounded-md bg-primary text-xs font-bold text-primary-foreground">
            S
          </div>
          <span class="truncate text-sm font-semibold tracking-tight">Agent Sentinel</span>
        </div>
        <div class="px-3 pt-2.5 pb-1">
          <ConnectionBadge />
        </div>
        <nav class="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 py-1.5">
          <For each={views()}>
            {(view) => <SidebarItem view={view} active={activeId() === view.id} onSelect={() => select(view)} />}
          </For>
        </nav>
        <Show when={hostSwitcher()}>
          <div class="shrink-0 border-t border-border p-2">{hostSwitcher()}</div>
        </Show>
      </aside>
      <div class="flex min-w-0 flex-1 flex-col">
        <Show when={actions()}>
          <header class="flex h-11 shrink-0 items-center justify-end gap-1.5 border-b border-border bg-card px-3">
            {actions()}
          </header>
        </Show>
        <ProtocolBanner />
        <main class="flex min-h-0 flex-1 flex-col overflow-hidden">{main()}</main>
      </div>
    </div>
  );

  const narrow = () => (
    <div data-layout="narrow" class="flex min-h-0 flex-1 flex-col">
      <Show when={(actions() || hostSwitcher()) && !chrome.immersive()}>
        <header class="safe-top-header no-scrollbar flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border bg-card px-2.5 pb-2">
          {hostSwitcher()}
          <div class="ml-auto flex shrink-0 items-center gap-1.5">{actions()}</div>
        </header>
      </Show>
      <main class="flex min-h-0 flex-1 flex-col overflow-hidden">{main()}</main>
      <nav data-nav="tabs" hidden={chrome.immersive()} class="safe-bottom shrink-0 border-t border-border bg-card">
        <div
          class="grid"
          style={{ "grid-template-columns": `repeat(${tabs().length + (hasMore() ? 1 : 0)}, minmax(0, 1fr))` }}
        >
          <For each={tabs()}>
            {(view) => (
              <TabItem
                id={view.id}
                label={view.label}
                icon={view.icon}
                active={activeId() === view.id}
                count={view.badge?.() ?? 0}
                tone={view.badgeTone}
                onSelect={() => select(view)}
              />
            )}
          </For>
          <Show when={hasMore()}>
            <TabItem
              id="more"
              label="More"
              icon={<PhosphorIcon name="list" class="h-4 w-4" />}
              active={overflow().some((v) => v.id === activeId())}
              count={overflowCount()}
              onSelect={() => setMoreOpen(true)}
            />
          </Show>
        </div>
      </nav>
      <BottomSheet open={moreOpen()} onOpenChange={setMoreOpen} title="More">
        <Show when={moreActions().length > 0}>
          <div data-more="actions" class="mb-2 grid grid-cols-2 gap-2 border-b border-border pb-3">
            <For each={moreActions()}>
              {(action) => (
                <button
                  type="button"
                  data-action={action.id}
                  onClick={() => {
                    setMoreOpen(false);
                    action.run();
                  }}
                  class="flex min-h-11 items-center justify-center gap-2 rounded-lg border border-border bg-secondary px-3 text-sm font-medium text-foreground active:bg-accent"
                >
                  <span class="text-base">{action.icon}</span>
                  <span>{action.label}</span>
                </button>
              )}
            </For>
          </div>
        </Show>
        <div class="flex flex-col gap-1">
          <For each={overflow()}>
            {(view) => (
              <button
                type="button"
                data-view={view.id}
                onClick={() => {
                  setMoreOpen(false);
                  select(view);
                }}
                class={[
                  "flex min-h-11 items-center gap-3 rounded-lg px-3 text-left text-sm font-medium active:bg-accent",
                  activeId() === view.id ? "bg-accent text-foreground" : "text-foreground",
                ].join(" ")}
              >
                <span class="w-5 text-center text-base">{view.icon}</span>
                <span class="flex-1">{view.label}</span>
                <Show when={(view.badge?.() ?? 0) > 0}>
                  <span class={["rounded-full px-1.5 text-[10px] font-bold", BADGE_TONES[view.badgeTone ?? "warning"]].join(" ")}>
                    {badgeText(view.badge?.() ?? 0)}
                  </span>
                </Show>
              </button>
            )}
          </For>
        </div>
      </BottomSheet>
    </div>
  );

  return (
    <ShellChromeContext value={chrome}>
      <div data-shell="" class="relative flex h-full w-full flex-col overflow-hidden bg-background text-foreground">
        <Show when={!daemon.authRequired()} fallback={<AuthScreen />}>
          <div
            ref={(el) => props.baseRef?.(el)}
            aria-hidden={props.obscured ? "true" : undefined}
            class={["flex min-h-0 flex-1 flex-col", props.obscured ? "pointer-events-none select-none" : ""].join(" ")}
          >
            <Show when={bp.isWide()} fallback={narrow()}>
              {wide()}
            </Show>
          </div>
          {props.children}
        </Show>

        <Show
          when={bp.isWide()}
          fallback={
            <div class="safe-top pointer-events-none absolute inset-x-3 top-2 z-50 mx-auto flex max-w-md flex-col gap-2">
              <ProtocolBanner floating />
              <OfflineBanner />
              <ToastList />
            </div>
          }
        >
          <div
            aria-live="polite"
            class="pointer-events-none fixed right-4 bottom-4 z-50 flex w-84 max-w-[calc(100vw-2rem)] flex-col gap-2"
          >
            <OfflineBanner />
            <ToastList />
          </div>
        </Show>
      </div>
    </ShellChromeContext>
  );
}

export type SentinelAppProps = SentinelProvidersProps & SentinelShellProps;

/** The providers and the shell in one, for an app whose views need nothing above the shell. */
export function SentinelApp(props: SentinelAppProps) {
  return (
    <SentinelProviders platform={props.platform} connection={props.connection}>
      <SentinelShell
        views={props.views}
        actions={props.actions}
        hostSwitcher={props.hostSwitcher}
        renderMain={props.renderMain}
        obscured={props.obscured}
        baseRef={props.baseRef}
        maxTabs={props.maxTabs}
      >
        {props.children}
      </SentinelShell>
    </SentinelProviders>
  );
}
