import { Show, createSignal } from "solid-js";
import { useShellChrome } from "../components/chrome";
import { RailTooltip } from "../components/RailTooltip";
import { useDaemon } from "../daemon/context";
import { LeashLoader } from "../components/LeashLoader";
import { PhosphorIcon } from "../components/PhosphorIcon";
import { UiButton } from "../components/primitives";

const RAIL_EASE = "duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]";

function useConnectionTone() {
  const daemon = useDaemon();
  const pid = () => daemon.state.status?.pid ?? "…";
  const stream = () => daemon.eventStream();
  const isDown = () => daemon.connectionState() === "daemon_down";

  return () => {
    if (stream() === "open") {
      return {
        pill: "border-status-running/30 bg-status-running/15 text-status-running",
        dot: "bg-status-running",
        loading: false,
        text: `pid ${pid()}`,
        tooltip: `Connected · pid ${pid()}`,
      };
    }
    if (stream() === "offline") {
      return {
        pill: "border-status-error/30 bg-status-error/15 text-status-error",
        dot: "bg-status-error",
        loading: false,
        text: isDown() ? "daemon down" : "offline",
        tooltip: isDown() ? "Daemon down" : "Offline · reconnecting",
      };
    }
    return {
      pill: "border-border bg-secondary text-muted-foreground",
      dot: "bg-status-idle",
      loading: true,
      text: "connecting",
      tooltip: "Connecting to the daemon",
    };
  };
}

/** Event-stream state pill for the local daemon (shows its pid while connected). */
export function ConnectionBadge(props: { compact?: boolean; class?: string }) {
  const tone = useConnectionTone();

  return (
    <RailTooltip label={tone().tooltip} enabled={Boolean(props.compact)} class="inline-flex">
      <span
        data-connection-badge={props.compact ? "compact" : "full"}
        title={props.compact ? undefined : tone().tooltip}
        aria-label={props.compact ? tone().tooltip : undefined}
        class={[
          "inline-flex h-5 items-center overflow-hidden rounded-full border font-mono text-[10px] font-medium transition-[max-width,padding,background-color,border-color]",
          RAIL_EASE,
          tone().pill,
          props.compact ? "max-w-5 px-[5px]" : "max-w-44 gap-1.5 px-2",
          props.class ?? "",
        ].join(" ")}
      >
        <Show
          when={tone().loading}
          fallback={<span class={["h-1.5 w-1.5 shrink-0 rounded-full", tone().dot].join(" ")} />}
        >
          <LeashLoader class="h-3.5 w-3.5" />
        </Show>
        <span
          aria-hidden={props.compact ? "true" : undefined}
          class={[
            "whitespace-nowrap transition-opacity",
            RAIL_EASE,
            props.compact ? "opacity-0" : "opacity-100",
          ].join(" ")}
        >
          {tone().text}
        </span>
      </span>
    </RailTooltip>
  );
}

export function ProtocolBanner(props: { floating?: boolean }) {
  const daemon = useDaemon();
  const issue = () => {
    const p = daemon.protocol();
    return p && !p.ok ? p : null;
  };
  return (
    <Show when={issue()}>
      {(i) => (
        <div
          role="status"
          data-banner="protocol"
          class={
            props.floating
              ? "pointer-events-auto rounded-xl border border-status-waiting/45 bg-popover/95 px-3.5 py-2.5 text-xs text-foreground shadow-xl backdrop-blur-sm"
              : "flex shrink-0 flex-wrap items-center gap-x-2 border-b border-status-waiting/35 bg-status-waiting/12 px-3 py-1.5 text-xs text-status-waiting"
          }
        >
          <span class="font-semibold">Protocol mismatch</span>
          <span class="font-mono text-[11px] opacity-80">
            {" "}
            daemon {i().daemon ?? "unknown"} · app {i().ui}
          </span>
          <span class={props.floating ? "block break-words text-muted-foreground" : ""}>{i().hint}</span>
        </div>
      )}
    </Show>
  );
}

/** Shown only when the platform can start the daemon (desktop). */
export function StartDaemonButton(props: { size?: "sm" | "lg"; class?: string }) {
  const daemon = useDaemon();
  const [starting, setStarting] = createSignal(false);
  const start = async () => {
    setStarting(true);
    try {
      await daemon.startDaemon?.();
    } finally {
      setStarting(false);
    }
  };
  return (
    <Show when={daemon.startDaemon}>
      <UiButton
        size={props.size ?? "sm"}
        class={props.class}
        disabled={starting()}
        onClick={() => void start()}
      >
        {starting() ? (
          <>
            <LeashLoader class="h-4 w-4" />
            Starting…
          </>
        ) : (
          "Start daemon"
        )}
      </UiButton>
    </Show>
  );
}

/** Only once the connection broke; the first connect shows nothing. */
export function OfflineBanner() {
  const daemon = useDaemon();
  const down = () => daemon.connectionState() === "daemon_down";
  return (
    <Show when={daemon.connectionState() !== "connected" || daemon.eventStream() === "offline"}>
      <div
        role="status"
        data-banner="offline"
        data-state={down() ? "daemon_down" : "reconnecting"}
        class="pointer-events-auto mx-auto flex items-center gap-2 rounded-full border border-status-error/45 bg-popover/95 py-1 pr-1 pl-3 text-[11px] font-medium text-status-error shadow-lg backdrop-blur-sm"
      >
        <LeashLoader class="h-4 w-4" />
        <span class="py-1 pr-2">{down() ? "Daemon not running · retrying" : "Reconnecting…"}</span>
        <Show when={down()}>
          <StartDaemonButton class="rounded-full" />
        </Show>
      </div>
    </Show>
  );
}

/** Multi-host status button for the shell's sidebar footer; `RemotesHostSwitcher` wires it to the hosts manager. */
export function HostSwitcherButton(props: { onClick: () => void; class?: string; compact?: boolean }) {
  const daemon = useDaemon();
  const chrome = useShellChrome();
  const tone = useConnectionTone();
  const hasRemotes = () => daemon.hasRemotes();
  const compact = () => props.compact ?? (chrome?.sidebarCollapsed() ?? false);
  const summary = () => {
    const hosts = daemon.hosts();
    const total = hosts.length;
    const connected = hosts.filter((h) => h.connectionState === "open").length;
    const connecting = hosts.some((h) => h.connectionState === "connecting");
    const hasError = hosts.some(
      (h) => h.connectionState === "error" || h.connectionState === "offline" || h.connectionState === "unauthorized",
    );
    const dot = hasError
      ? "bg-status-error"
      : connected === total
        ? "bg-status-running"
        : "bg-status-waiting";
    const details = hosts.map((h) => `${h.name}: ${h.connectionState}`).join(" · ");
    return { total, connected, connecting, hasError, dot, details };
  };
  const tooltip = () =>
    hasRemotes()
      ? `${summary().connected}/${summary().total} hosts connected · ${summary().details}`
      : `Local · ${tone().tooltip}`;
  const label = () =>
    hasRemotes()
      ? `Hosts: ${summary().connected} of ${summary().total} connected — manage remote hosts`
      : `Host: Local (${tone().tooltip}) — manage remote hosts`;
  return (
    <RailTooltip label={tooltip()} enabled={compact()} class={props.class ?? "inline-flex"}>
      <button
        type="button"
        onClick={() => props.onClick()}
        title={compact() ? undefined : label()}
        aria-label={compact() ? label() : undefined}
        data-host={hasRemotes() ? "multi" : "local"}
        data-hosts-connected={summary().connected}
        data-hosts-total={summary().total}
        class={[
          "inline-flex h-8 max-w-full cursor-pointer touch-manipulation items-center overflow-hidden rounded-md border border-border bg-background/70 px-0 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
          props.class ?? "",
        ].join(" ")}
      >
        <span class="flex w-[38px] shrink-0 items-center justify-center gap-1">
          <Show
            when={hasRemotes() ? summary().connecting : tone().loading}
            fallback={
              <span
                class={[
                  "h-1.5 w-1.5 shrink-0 rounded-full",
                  hasRemotes() ? summary().dot : tone().dot,
                ].join(" ")}
              />
            }
          >
            <LeashLoader class="h-3.5 w-3.5" />
          </Show>
          <PhosphorIcon name="hard-drives" class="h-3.5 w-3.5 opacity-85" />
        </span>
        <span
          aria-hidden={compact() ? "true" : undefined}
          class={[
            "flex min-w-0 flex-1 items-center gap-1.5 pr-2 whitespace-nowrap transition-[opacity,transform]",
            RAIL_EASE,
            compact() ? "pointer-events-none -translate-x-1 opacity-0" : "translate-x-0 opacity-100",
          ].join(" ")}
        >
          <Show
            when={hasRemotes()}
            fallback={
              <>
                <span class="min-w-0 truncate text-left">Local</span>
                <span
                  data-connection-badge="inline"
                  class={[
                    "inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none",
                    tone().pill,
                  ].join(" ")}
                >
                  {tone().text}
                </span>
              </>
            }
          >
            <span class="min-w-0 truncate text-left text-foreground">
              {summary().connected}/{summary().total} hosts
            </span>
          </Show>
          <span class="ml-auto flex shrink-0 items-center gap-1">
            <PhosphorIcon name="caret-down" class="h-3 w-3 shrink-0 opacity-70" />
          </span>
        </span>
      </button>
    </RailTooltip>
  );
}
