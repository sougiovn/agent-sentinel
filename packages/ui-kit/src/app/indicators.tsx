import { Match, Show, Switch } from "solid-js";
import { useDaemon } from "../daemon/context";
import { Badge } from "../components/primitives";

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
          offline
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

/** Only once the stream has dropped; the first connect shows nothing. */
export function OfflineBanner() {
  const daemon = useDaemon();
  return (
    <Show when={daemon.eventStream() === "offline"}>
      <div
        role="status"
        data-banner="offline"
        class="pointer-events-auto mx-auto flex items-center gap-1.5 rounded-full border border-red-500/40 bg-red-950/95 px-3 py-1 text-[11px] font-medium text-red-100 shadow-lg backdrop-blur-sm"
      >
        <span class="h-1.5 w-1.5 rounded-full bg-red-400" />
        Offline · reconnecting
      </div>
    </Show>
  );
}

/** The active host, for the shell's host-switcher slot. Opening the remotes UI is up to the app. */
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
      <span class="text-[9px] opacity-70">▾</span>
    </button>
  );
}
