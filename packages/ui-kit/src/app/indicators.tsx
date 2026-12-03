import { Match, Show, Switch, createSignal } from "solid-js";
import { useDaemon } from "../daemon/context";
import { PhosphorIcon } from "../components/PhosphorIcon";
import { Badge, UiButton } from "../components/primitives";

/** Event-stream state: the daemon's pid while connected. */
export function ConnectionBadge() {
  const daemon = useDaemon();
  return (
    <Switch>
      <Match when={daemon.eventStream() === "open"}>
        <Badge variant="success" title="Connected to the daemon's event stream">
          <span class="h-1.5 w-1.5 rounded-full bg-emerald-400" />
          pid {daemon.state.status?.pid ?? "…"}
        </Badge>
      </Match>
      <Match when={daemon.eventStream() === "offline"}>
        <Badge variant="destructive" title="Reconnecting to the daemon">
          <span class="h-1.5 w-1.5 rounded-full bg-red-400" />
          {daemon.connectionState() === "daemon_down" ? "daemon down" : "offline"}
        </Badge>
      </Match>
      <Match when={daemon.eventStream() === "connecting"}>
        <Badge variant="secondary">
          <span class="h-1.5 w-1.5 animate-pulse rounded-full bg-zinc-400" />
          connecting
        </Badge>
      </Match>
    </Switch>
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
              ? "pointer-events-auto rounded-xl border border-amber-500/40 bg-amber-950/95 px-3.5 py-2.5 text-xs text-amber-100 shadow-xl backdrop-blur-sm"
              : "flex shrink-0 flex-wrap items-center gap-x-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-300"
          }
        >
          <span class="font-semibold">Protocol mismatch</span>
          <span class="font-mono text-[11px] opacity-80">
            {" "}
            daemon {i().daemon ?? "unknown"} · app {i().ui}
          </span>
          <span class={props.floating ? "block break-words text-amber-200/90" : ""}>{i().hint}</span>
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
        {starting() ? "Starting…" : "Start daemon"}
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
        class="pointer-events-auto mx-auto flex items-center gap-2 rounded-full border border-red-500/40 bg-red-950/95 py-1 pr-1 pl-3 text-[11px] font-medium text-red-100 shadow-lg backdrop-blur-sm"
      >
        <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-red-400" />
        <span class="py-1 pr-2">{down() ? "Daemon not running · retrying" : "Reconnecting…"}</span>
        <Show when={down()}>
          <StartDaemonButton class="rounded-full" />
        </Show>
      </div>
    </Show>
  );
}

/** The active host, for the shell's host-switcher slot; `RemotesHostSwitcher` wires it to the hosts manager. */
export function HostSwitcherButton(props: { onClick: () => void; class?: string }) {
  const daemon = useDaemon();
  const isLocal = () => daemon.activeHost().id === "local";
  return (
    <button
      type="button"
      onClick={() => props.onClick()}
      title="Switch active daemon host or manage remote hosts"
      data-host={daemon.activeHost().id}
      class={[
        "inline-flex h-7 max-w-full items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition-colors cursor-pointer touch-manipulation",
        isLocal()
          ? "border-border bg-background/70 text-muted-foreground hover:bg-accent hover:text-foreground"
          : "border-amber-500/45 bg-amber-500/15 text-amber-300 hover:bg-amber-500/25",
        props.class ?? "",
      ].join(" ")}
    >
      <span class={["h-1.5 w-1.5 shrink-0 rounded-full", isLocal() ? "bg-sky-400" : "bg-amber-400"].join(" ")} />
      <span class="min-w-0 truncate">{daemon.activeHost().name}</span>
      <Show when={daemon.remotes().length > 0}>
        <span class="rounded bg-background/60 px-1 font-mono text-[10px] opacity-80">+{daemon.remotes().length}</span>
      </Show>
      <PhosphorIcon name="caret-down" class="h-3 w-3 opacity-70" />
    </button>
  );
}
