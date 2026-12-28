import { For, Show, createSignal, untrack, type Accessor } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useDaemon } from "../daemon/context";
import { isLocalHost, type HostConnectionState, type HostDescriptor } from "../daemon/hosts";
import { LeashLoader } from "./LeashLoader";
import { PhosphorIcon } from "./PhosphorIcon";
import { Badge } from "./primitives";

function collapseKey(view: string, hostId: string): string {
  return `leash:host-section-collapsed:${view}:${hostId}`;
}

function readCollapsed(view: string, hostId: string): boolean {
  try {
    return localStorage.getItem(collapseKey(view, hostId)) === "1";
  } catch {
    return false;
  }
}

function writeCollapsed(view: string, hostId: string, collapsed: boolean): void {
  try {
    if (collapsed) localStorage.setItem(collapseKey(view, hostId), "1");
    else localStorage.removeItem(collapseKey(view, hostId));
  } catch {
    // storage can be unavailable
  }
}

export function hostDotClass(state: HostConnectionState): string {
  switch (state) {
    case "open":
      return "bg-status-running";
    case "connecting":
      return "bg-status-waiting";
    case "offline":
    case "error":
    case "unauthorized":
      return "bg-status-error";
    case "disconnected":
      return "bg-status-idle";
  }
}

export function hostStatusLabel(host: HostDescriptor): string | null {
  switch (host.connectionState) {
    case "open":
      return null;
    case "connecting":
      return "Connecting…";
    case "offline":
      return "Offline";
    case "unauthorized":
      return "Unauthorized";
    case "error":
      return host.error ? "Error" : "Unreachable";
    case "disconnected":
      return "Disconnected";
  }
}

/** Compact pill naming a remote host (hidden for `local` unless `showLocal` is set). */
export function HostBadge(props: { hostId: string; hostName?: string; showLocal?: boolean; class?: string }) {
  const daemon = useDaemon();
  const local = () => isLocalHost(props.hostId);
  const label = () => props.hostName ?? daemon.hostName(props.hostId);
  return (
    <Show when={props.showLocal || !local()}>
      <span data-host-badge={props.hostId} class="inline-flex shrink-0">
        <Badge
          variant={local() ? "secondary" : "warning"}
          class={["gap-1 font-mono text-[10px]", props.class ?? ""].join(" ")}
        >
          <PhosphorIcon name="hard-drives" class="h-2.5 w-2.5 shrink-0" />
          <span class="truncate">{label()}</span>
        </Badge>
      </span>
    </Show>
  );
}

/**
 * Collapsible top-level Host section used across unified multi-host views.
 * When `daemon.hasRemotes()` is false, callers can skip wrapping or pass `bare` to render
 * children without extra chrome.
 */
export function HostSection(props: {
  view: string;
  host: HostDescriptor;
  count: number;
  /** Optional right-side header action (e.g. a per-host "+ New" button). */
  action?: JSX.Element;
  /** Render children without the collapsible header (used when no remotes exist). */
  bare?: boolean;
  /** Class applied to the outer section wrapper. */
  class?: string;
  /** Class applied to the header button bar. */
  headerClass?: string;
  /** Class applied to the body container when expanded. */
  bodyClass?: string;
  children: JSX.Element;
}) {
  const daemon = useDaemon();
  const [collapsed, setCollapsed] = createSignal(untrack(() => readCollapsed(props.view, props.host.id)));

  const toggle = () => {
    const next = !collapsed();
    setCollapsed(next);
    writeCollapsed(props.view, props.host.id, next);
  };

  const statusText = () => hostStatusLabel(props.host);
  const canConnect = () =>
    !props.host.isLocal &&
    (props.host.connectionState === "disconnected" ||
      props.host.connectionState === "error" ||
      props.host.connectionState === "offline" ||
      props.host.connectionState === "unauthorized");

  return (
    <Show when={!props.bare} fallback={props.children}>
      <section data-host-section={props.host.id} class={props.class ?? "space-y-1.5"}>
        <div
          class={[
            "flex items-center gap-1.5 px-1.5 py-1",
            props.headerClass ?? "",
          ].join(" ")}
        >
          <button
            type="button"
            data-host-toggle={props.host.id}
            aria-expanded={collapsed() ? "false" : "true"}
            onClick={toggle}
            class="flex min-w-0 flex-1 cursor-pointer touch-manipulation items-center gap-1.5 rounded-md px-1 py-0.5 text-left text-[11px] font-semibold tracking-wide text-muted-foreground uppercase transition-colors hover:bg-muted/70 hover:text-foreground"
          >
            <PhosphorIcon
              name="caret-down"
              class={[
                "h-3 w-3 shrink-0 transition-transform duration-150",
                collapsed() ? "-rotate-90" : "rotate-0",
              ].join(" ")}
            />
            <Show
              when={props.host.connectionState === "connecting"}
              fallback={<span class={["h-1.5 w-1.5 shrink-0 rounded-full", hostDotClass(props.host.connectionState)].join(" ")} />}
            >
              <LeashLoader class="h-3 w-3 shrink-0" />
            </Show>
            <span class="min-w-0 truncate">{props.host.name}</span>
            <span class="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none text-muted-foreground">
              {props.count}
            </span>
            <Show when={statusText()}>
              {(label) => (
                <span
                  class={[
                    "truncate text-[10px] font-normal normal-case tracking-normal",
                    props.host.connectionState === "connecting" ? "text-muted-foreground" : "text-status-error",
                  ].join(" ")}
                  title={props.host.error ?? label()}
                >
                  · {label()}
                </span>
              )}
            </Show>
          </button>
          <Show when={canConnect()}>
            <button
              type="button"
              data-host-connect={props.host.id}
              onClick={() => void daemon.connectRemoteHost(props.host.id, { force: true })}
              class="inline-flex h-6 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-md px-2 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground active:bg-accent"
            >
              {props.host.connectionState === "disconnected" ? "Connect" : "Retry"}
            </button>
          </Show>
          {props.action}
        </div>
        <Show when={!collapsed()}>
          <div class={props.bodyClass ?? ""}>
            <Show
              when={
                props.host.isLocal ||
                props.host.loaded ||
                props.count > 0 ||
                props.host.connectionState === "open"
              }
              fallback={
                <div class="mx-1.5 rounded-lg border border-dashed border-border/80 bg-card/40 px-3 py-2 text-xs text-muted-foreground">
                  <Show when={props.host.connectionState === "connecting"}>
                    <span class="inline-flex items-center gap-1.5">
                      <LeashLoader class="h-3.5 w-3.5" />
                      Connecting to {props.host.name}…
                    </span>
                  </Show>
                  <Show when={props.host.connectionState === "disconnected"}>
                    <span>Disconnected. Connect to load records from {props.host.name}.</span>
                  </Show>
                  <Show
                    when={
                      props.host.connectionState === "error" ||
                      props.host.connectionState === "offline" ||
                      props.host.connectionState === "unauthorized"
                    }
                  >
                    <span class="text-status-error">
                      {props.host.error ?? `Could not reach ${props.host.name}.`}
                    </span>
                  </Show>
                </div>
              }
            >
              {props.children}
            </Show>
          </div>
        </Show>
      </section>
    </Show>
  );
}

/**
 * Host selector pills for creation dialogs (New Session, New Project, New Routine, New Terminal)
 * and the Settings target switcher. Hidden automatically when no remote hosts are configured.
 */
export function HostPicker(props: {
  value: string;
  onChange: (hostId: string) => void;
  /** Only allow picking connected hosts (default true for creation forms; false for Settings). */
  connectedOnly?: boolean;
  label?: string;
  class?: string;
}) {
  const daemon = useDaemon();
  const hosts: Accessor<HostDescriptor[]> = daemon.hosts;
  const connectedOnly = () => props.connectedOnly ?? true;

  return (
    <Show when={daemon.hasRemotes()}>
      <div class={props.class ?? ""}>
        <Show when={props.label !== ""}>
          <span class="mb-1.5 block text-xs font-medium text-muted-foreground">
            {props.label ?? "Host"}
          </span>
        </Show>
        <div role="radiogroup" aria-label={props.label ?? "Host"} class="flex flex-wrap gap-1.5">
          <For each={hosts()}>
            {(host) => {
              const selectable = () =>
                !connectedOnly() ||
                host.isLocal ||
                daemon.hostStore(host.id) !== null;
              const active = () => props.value === host.id;
              return (
                <button
                  type="button"
                  role="radio"
                  aria-checked={active() ? "true" : "false"}
                  data-host-choice={host.id}
                  disabled={!selectable()}
                  onClick={() => props.onChange(host.id)}
                  title={!selectable() ? `${host.name} is not connected` : host.name}
                  class={[
                    "inline-flex cursor-pointer touch-manipulation items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45",
                    active()
                      ? "border-primary bg-accent text-foreground"
                      : "border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground",
                  ].join(" ")}
                >
                  <span class={["h-1.5 w-1.5 shrink-0 rounded-full", hostDotClass(host.connectionState)].join(" ")} />
                  <span>{host.name}</span>
                </button>
              );
            }}
          </For>
        </div>
      </div>
    </Show>
  );
}
