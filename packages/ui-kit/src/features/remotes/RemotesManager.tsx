import { For, Show, createSignal, onSettled } from "solid-js";
import type { JSX } from "@solidjs/web";
import type { ShellView } from "../../app/LeashApp";
import { hostDotClass, hostStatusLabel } from "../../components/HostSection";
import { LeashLoader } from "../../components/LeashLoader";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { ConnectionBadge, HostSwitcherButton } from "../../app/indicators";
import { Overlay } from "../../components/Overlay";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { RemoteHostConfig, RemoteHostStatus } from "../../daemon/generated/protocol";
import { usePlatform } from "../../platform";
import { usePaletteCommands, type PaletteCommand } from "../palette/commands";
import {
  draftFromConfig,
  emptyRemoteDraft,
  remoteBodyFromDraft,
  useRemoteHosts,
  type RemoteAuthMode,
  type RemoteHostDraft,
  type RemoteHosts,
} from "./useRemoteHosts";

const choiceCls = (active: boolean) =>
  [
    "flex cursor-pointer touch-manipulation flex-col gap-0.5 rounded-lg border px-3 py-2 text-left transition-colors",
    active ? "border-primary bg-accent text-foreground" : "border-border bg-background text-muted-foreground hover:bg-muted",
  ].join(" ");

function Field(props: { label: string; children: JSX.Element; class?: string }) {
  return (
    <label class={["block", props.class ?? ""].join(" ")}>
      <span class="mb-1 block text-xs font-medium text-muted-foreground">{props.label}</span>
      {props.children}
    </label>
  );
}

/** Add or edit one remote host: HTTP(S) URL or SSH tunnel, token from an env var or inline. */
export function RemoteHostForm(props: {
  hosts: RemoteHosts;
  /** The host being edited, with its saved config; null adds a new one. */
  editing: RemoteHostConfig | null;
  onDone: () => void;
}) {
  const [draft, setDraft] = createSignal<RemoteHostDraft>(props.editing ? draftFromConfig(props.editing) : emptyRemoteDraft());
  const [formError, setFormError] = createSignal<string | null>(null);
  const [submitting, setSubmitting] = createSignal(false);
  const patch = (fields: Partial<RemoteHostDraft>) => setDraft((d) => ({ ...d, ...fields }));
  const editing = () => props.editing !== null;

  async function submit(e: Event) {
    e.preventDefault();
    const res = remoteBodyFromDraft(draft(), props.editing);
    if ("error" in res) {
      setFormError(res.error);
      return;
    }
    setFormError(null);
    setSubmitting(true);
    try {
      if (await props.hosts.save(res.body)) props.onDone();
      else setFormError(props.hosts.error());
    } finally {
      setSubmitting(false);
    }
  }

  const authChoices: Array<{ id: RemoteAuthMode; label: string; desc: string }> = [
    { id: "none", label: "None", desc: "The remote runs --no-auth" },
    { id: "env", label: "Env var", desc: "Recommended" },
    { id: "token", label: "Inline token", desc: "Stored in config" },
  ];

  return (
    <form data-remote-form={props.editing?.id ?? "new"} onSubmit={(e) => void submit(e)} class="space-y-3">
      <Show when={formError()}>
        {(err) => (
          <div role="alert" data-remote-form-error="" class="rounded-md border border-status-error/35 bg-status-error/10 px-2.5 py-1.5 text-xs text-status-error">
            {err()}
          </div>
        )}
      </Show>
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Host ID">
          <input
            type="text"
            name="remote-id"
            value={draft().id}
            disabled={editing()}
            onInput={(e) => patch({ id: e.currentTarget.value })}
            placeholder="my-server"
            autocapitalize="off"
            spellcheck={false}
            class={`${INPUT_CLS} font-mono`}
          />
        </Field>
        <Field label="Display name">
          <input
            type="text"
            name="remote-name"
            value={draft().name}
            onInput={(e) => patch({ name: e.currentTarget.value })}
            placeholder="My server"
            class={INPUT_CLS}
          />
        </Field>
      </div>

      <div>
        <span class="mb-1.5 block text-xs font-medium text-muted-foreground">Transport</span>
        <div class="grid grid-cols-2 gap-2">
          <button
            type="button"
            data-transport="ssh_tunnel"
            aria-pressed={draft().transport === "ssh_tunnel" ? "true" : "false"}
            onClick={() => patch({ transport: "ssh_tunnel" })}
            class={choiceCls(draft().transport === "ssh_tunnel")}
          >
            <span class="text-xs font-medium text-foreground">SSH tunnel</span>
            <span class="text-[10px] text-muted-foreground">Port forward with ssh -L</span>
          </button>
          <button
            type="button"
            data-transport="http"
            aria-pressed={draft().transport === "http" ? "true" : "false"}
            onClick={() => patch({ transport: "http" })}
            class={choiceCls(draft().transport === "http")}
          >
            <span class="text-xs font-medium text-foreground">HTTP(S)</span>
            <span class="text-[10px] text-muted-foreground">Tailscale or another URL</span>
          </button>
        </div>
      </div>

      <Show
        when={draft().transport === "ssh_tunnel"}
        fallback={
          <Field label="Daemon URL">
            <input
              type="url"
              name="remote-url"
              value={draft().url}
              onInput={(e) => patch({ url: e.currentTarget.value })}
              placeholder="https://my-host.my-tailnet.ts.net"
              autocapitalize="off"
              spellcheck={false}
              class={`${INPUT_CLS} font-mono`}
            />
          </Field>
        }
      >
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label="SSH target" class="sm:col-span-2">
            <input
              type="text"
              name="remote-ssh"
              value={draft().sshTarget}
              onInput={(e) => patch({ sshTarget: e.currentTarget.value })}
              placeholder="me@my-server"
              autocapitalize="off"
              spellcheck={false}
              class={`${INPUT_CLS} font-mono`}
            />
          </Field>
          <Field label="Remote port">
            <input
              type="number"
              name="remote-port"
              min={1}
              max={65535}
              value={draft().remotePort}
              onInput={(e) => patch({ remotePort: e.currentTarget.value })}
              class={`${INPUT_CLS} font-mono`}
            />
          </Field>
        </div>
      </Show>

      <div>
        <span class="mb-1.5 block text-xs font-medium text-muted-foreground">Authentication</span>
        <div class="grid grid-cols-3 gap-2">
          <For each={authChoices}>
            {(c) => (
              <button
                type="button"
                data-auth={c.id}
                aria-pressed={draft().auth === c.id ? "true" : "false"}
                onClick={() => patch({ auth: c.id })}
                class={choiceCls(draft().auth === c.id)}
              >
                <span class="text-xs font-medium text-foreground">{c.label}</span>
                <span class="text-[10px] text-muted-foreground">{c.desc}</span>
              </button>
            )}
          </For>
        </div>
      </div>
      <Show when={draft().auth === "env"}>
        <Field label="Environment variable with the token">
          <input
            type="text"
            name="remote-token-env"
            value={draft().tokenEnv}
            onInput={(e) => patch({ tokenEnv: e.currentTarget.value })}
            placeholder="LEASH_REMOTE_TOKEN"
            autocapitalize="off"
            spellcheck={false}
            class={`${INPUT_CLS} font-mono`}
          />
        </Field>
      </Show>
      <Show when={draft().auth === "token"}>
        <Field label="Bearer token">
          <input
            type="password"
            name="remote-token"
            value={draft().token}
            onInput={(e) => patch({ token: e.currentTarget.value })}
            placeholder={props.editing?.token ? "unchanged" : "bearer token"}
            autocomplete="off"
            class={`${INPUT_CLS} font-mono`}
          />
        </Field>
      </Show>

      <label class="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-border bg-background/60 px-3 py-2">
        <div class="min-w-0">
          <div class="text-xs font-medium text-foreground">Auto-connect on startup</div>
          <div class="text-[11px] text-muted-foreground">
            Automatically connect and stream sessions from this host when the app opens
          </div>
        </div>
        <input
          type="checkbox"
          name="remote-auto-connect"
          checked={draft().autoConnect}
          onChange={(e) => patch({ autoConnect: e.currentTarget.checked })}
          class="h-4 w-4 shrink-0 accent-action pointer-coarse:h-5 pointer-coarse:w-5"
        />
      </label>

      <div class="flex items-center justify-end gap-2 pt-1">
        <UiButton variant="ghost" size="md" onClick={() => props.onDone()}>
          Cancel
        </UiButton>
        <UiButton type="submit" size="md" disabled={submitting()}>
          {submitting() ? (
            <>
              <LeashLoader class="h-4 w-4" />
              Saving…
            </>
          ) : editing() ? (
            "Save changes"
          ) : (
            "Add host"
          )}
        </UiButton>
      </div>
    </form>
  );
}

function RemoteCard(props: { remote: RemoteHostStatus; hosts: RemoteHosts; onEdit: () => void }) {
  const daemon = useDaemon();
  const busy = () => props.hosts.busyId() === props.remote.id;
  const [confirmDelete, setConfirmDelete] = createSignal(false);
  const descriptor = () => props.hosts.hosts().find((h) => h.id === props.remote.id) ?? null;
  const liveConnected = () => {
    const d = descriptor();
    return d ? d.connectionState === "open" : props.remote.connected;
  };
  const liveConnecting = () => descriptor()?.connectionState === "connecting";
  const liveError = () => descriptor()?.error ?? props.remote.error;
  const statusLabel = () => (descriptor() ? hostStatusLabel(descriptor()!) : props.remote.connected ? null : "Disconnected");
  const liveState = () => daemon.hostStore(props.remote.id)?.state ?? null;
  const sessionCount = () => liveState()?.sessions.length ?? props.remote.sessions;
  const terminalCount = () => liveState()?.terminals.length ?? props.remote.terminals;
  const prCount = () => liveState()?.prs.length ?? props.remote.prs;

  return (
    <div
      data-remote={props.remote.id}
      data-connected={liveConnected() ? "true" : undefined}
      class={[
        "space-y-2.5 rounded-xl border p-3.5 text-xs transition-colors",
        liveConnected() ? "border-status-running/35 bg-status-running/5" : "border-border bg-background/60",
      ].join(" ")}
    >
      <div class="min-w-0 space-y-1">
        <div class="flex flex-wrap items-center gap-1.5">
          <Show
            when={liveConnecting()}
            fallback={
              <span
                class={[
                  "h-2 w-2 shrink-0 rounded-full",
                  descriptor()
                    ? hostDotClass(descriptor()!.connectionState)
                    : props.remote.connected
                      ? "bg-status-running"
                      : "bg-status-error",
                ].join(" ")}
              />
            }
          >
            <LeashLoader class="h-3.5 w-3.5 shrink-0" />
          </Show>
          <span class="text-sm font-semibold text-foreground">{props.remote.name}</span>
          <span class="font-mono text-[11px] text-muted-foreground">({props.remote.id})</span>
          <Badge variant={props.remote.transport === "ssh_tunnel" ? "info" : "secondary"}>
            {props.remote.transport === "ssh_tunnel" ? "SSH tunnel" : "HTTP"}
          </Badge>
          <Show when={props.remote.has_token}>
            <Badge variant="secondary">token</Badge>
          </Show>
          <Show when={props.remote.auto_connect === false}>
            <Badge variant="secondary">manual</Badge>
          </Show>
          <Show when={props.remote.daemon_version}>{(v) => <Badge variant="secondary">v{v()}</Badge>}</Show>
          <Show
            when={liveConnected()}
            fallback={
              <Show when={statusLabel()}>
                {(label) => <Badge variant={liveError() ? "destructive" : "secondary"}>{label()}</Badge>}
              </Show>
            }
          >
            <Badge variant="success">connected</Badge>
          </Show>
        </div>
        <div class="flex flex-wrap items-center gap-x-3 gap-y-0.5 break-all font-mono text-[11px] text-muted-foreground">
          <Show when={props.remote.effective_url}>{(u) => <span class="text-action">{u()}</span>}</Show>
          <Show when={props.remote.ssh_target}>
            {(ssh) => (
              <span>
                ssh {ssh()} → :{props.remote.remote_port}
                <Show when={props.remote.local_tunnel_port}>{(lp) => ` (local :${lp()})`}</Show>
              </span>
            )}
          </Show>
        </div>
        <Show when={liveConnected() || props.remote.connected}>
          <div class="flex flex-wrap items-center gap-2 pt-0.5 text-[11px] text-muted-foreground">
            <span class="rounded bg-muted px-1.5 py-0.5 font-mono">{sessionCount()} sessions</span>
            <span class="rounded bg-muted px-1.5 py-0.5 font-mono">{terminalCount()} terminals</span>
            <span class="rounded bg-muted px-1.5 py-0.5 font-mono">{prCount()} PRs</span>
          </div>
        </Show>
      </div>
      <Show when={liveError()}>
        {(err) => <div class="rounded-md border border-status-error/35 bg-status-error/10 px-2.5 py-1.5 font-mono text-[11px] text-status-error">{err()}</div>}
      </Show>
      <div class="flex flex-wrap items-center gap-1.5">
        <Show
          when={liveConnected() || props.remote.connected}
          fallback={
            <UiButton size="sm" disabled={busy() || liveConnecting()} onClick={() => void props.hosts.connect(props.remote.id)}>
              {busy() || liveConnecting() ? (
                <>
                  <LeashLoader class="h-4 w-4" />
                  Connecting…
                </>
              ) : (
                "Connect"
              )}
            </UiButton>
          }
        >
          <UiButton size="sm" variant="outline" disabled={busy()} onClick={() => void props.hosts.disconnect(props.remote.id)}>
            Disconnect
          </UiButton>
        </Show>
        <UiButton size="sm" variant="ghost" disabled={busy()} onClick={() => props.onEdit()}>
          Edit
        </UiButton>
        <Show
          when={confirmDelete()}
          fallback={
            <UiButton size="sm" variant="ghost" disabled={busy()} class="text-status-error" onClick={() => setConfirmDelete(true)}>
              Delete
            </UiButton>
          }
        >
          <UiButton size="sm" variant="destructive" disabled={busy()} onClick={() => void props.hosts.remove(props.remote.id)}>
            Confirm delete
          </UiButton>
          <UiButton size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
            Keep
          </UiButton>
        </Show>
      </div>
    </div>
  );
}

/** The local daemon and every remote host, with the add/edit form in place of the list. */
export function RemotesPanel(props: { hosts?: RemoteHosts }) {
  const hosts = props.hosts ?? useRemoteHosts();
  const platform = usePlatform();
  const [form, setForm] = createSignal<{ editing: RemoteHostConfig | null } | null>(null);

  onSettled(() => {
    void hosts.refresh();
  });

  async function edit(remote: RemoteHostStatus) {
    try {
      const cfg = await hosts.configFor(remote.id);
      setForm({
        editing: cfg ?? {
          id: remote.id,
          name: remote.name,
          transport: remote.transport,
          remotePort: remote.remote_port,
          autoConnect: remote.auto_connect,
        },
      });
    } catch {
      setForm({
        editing: {
          id: remote.id,
          name: remote.name,
          transport: remote.transport,
          remotePort: remote.remote_port,
          autoConnect: remote.auto_connect,
        },
      });
    }
  }

  return (
    <div data-remotes-panel="" class="space-y-4 text-xs">
      <Show when={hosts.error() && !form()}>
        <div role="alert" class="flex items-center justify-between gap-2 rounded-md border border-status-error/35 bg-status-error/10 px-3 py-2 text-status-error">
          <span class="min-w-0 break-words">{hosts.error()}</span>
          <button type="button" class="shrink-0 cursor-pointer underline" onClick={() => hosts.clearError()}>
            dismiss
          </button>
        </div>
      </Show>
      <Show
        when={form()}
        fallback={
          <>
            <div
              data-remote="local"
              data-connected="true"
              class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-status-running/40 bg-status-running/8 p-3.5"
            >
              <div class="min-w-0 space-y-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="h-2 w-2 rounded-full bg-status-running" />
                  <span class="text-sm font-semibold text-foreground">Local daemon</span>
                  <ConnectionBadge />
                </div>
                <p class="text-[11px] text-muted-foreground">
                  {platform.kind === "pwa" ? "The daemon serving this app. " : ""}Manages the remote host list and SSH tunnels; connected hosts stream side by side.
                </p>
              </div>
            </div>
            <div class="space-y-2">
              <div class="flex items-center justify-between gap-2">
                <span class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Remote hosts ({hosts.remotes().length})
                </span>
                <div class="flex items-center gap-1.5">
                  <UiButton size="sm" variant="ghost" disabled={hosts.loading()} onClick={() => void hosts.refresh()}>
                    {hosts.loading() ? (
                      <>
                        <LeashLoader class="h-4 w-4" />
                        Refreshing…
                      </>
                    ) : (
                      "Refresh"
                    )}
                  </UiButton>
                  <UiButton size="sm" variant="outline" onClick={() => setForm({ editing: null })}>
                    + Add host
                  </UiButton>
                </div>
              </div>
              <Show
                when={hosts.remotes().length > 0}
                fallback={
                  <div class="rounded-lg border border-dashed border-border p-4 text-center text-muted-foreground">
                    No remote hosts yet. Add one reached over an SSH tunnel or HTTP(S) to see its sessions alongside local ones.
                  </div>
                }
              >
                <div class="space-y-2.5">
                  <For each={hosts.remotes()} keyed={(r) => r.id}>
                    {(remote) => <RemoteCard remote={remote()} hosts={hosts} onEdit={() => void edit(remote())} />}
                  </For>
                </div>
              </Show>
            </div>
          </>
        }
      >
        {(f) => <RemoteHostForm hosts={hosts} editing={f().editing} onDone={() => setForm(null)} />}
      </Show>
    </div>
  );
}

export function RemotesOverlay(props: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Overlay
      open={props.open}
      onOpenChange={props.onOpenChange}
      title="Hosts"
      description="Connect multiple Leash daemons to view and control all hosts together."
      size="lg"
      tall
    >
      <Show when={props.open}>
        <RemotesPanel />
      </Show>
    </Overlay>
  );
}

/** Palette commands for hosts: open the manager, or connect / disconnect a remote host. */
export function useRemotesPaletteCommands(openManager: () => void) {
  const hosts = useRemoteHosts();
  usePaletteCommands(() => {
    const allHosts = hosts.hosts();
    const connected = allHosts.filter((h) => h.connectionState === "open").length;
    const list: PaletteCommand[] = [
      {
        id: "hosts:manage",
        group: "Hosts",
        title: "Manage remote hosts",
        subtitle:
          allHosts.length > 1
            ? `${connected}/${allHosts.length} hosts connected`
            : "Local daemon only",
        keywords: "remote host ssh tailscale tunnel connect disconnect",
        run: openManager,
      },
    ];
    for (const remote of hosts.remotes()) {
      const desc = allHosts.find((h) => h.id === remote.id);
      const isUp = desc ? desc.connectionState === "open" : remote.connected;
      list.push({
        id: isUp ? `hosts:disconnect:${remote.id}` : `hosts:connect:${remote.id}`,
        group: "Hosts",
        title: isUp ? `Disconnect ${remote.name}` : `Connect ${remote.name}`,
        subtitle: remote.effective_url ?? remote.ssh_target ?? remote.transport,
        badge: isUp ? "connected" : "offline",
        badgeVariant: isUp ? "success" : "secondary",
        keywords: `remote host ${isUp ? "disconnect" : "connect"} ${remote.id} ${remote.name}`,
        run: () => void (isUp ? hosts.disconnect(remote.id) : hosts.connect(remote.id)),
      });
    }
    return list;
  });
}

/** The shell's hosts status slot: opens the hosts manager. */
export function RemotesHostSwitcher(props: { class?: string }) {
  const [open, setOpen] = createSignal(false);
  useRemotesPaletteCommands(() => setOpen(true));
  return (
    <>
      <HostSwitcherButton class={props.class} onClick={() => setOpen(true)} />
      <RemotesOverlay open={open()} onOpenChange={setOpen} />
    </>
  );
}

export function remotesShellView(): ShellView {
  const hosts = useRemoteHosts();
  return {
    id: "remotes",
    label: "Hosts",
    icon: <PhosphorIcon name="hard-drives" class="h-4 w-4" />,
    badge: () => hosts.hosts().filter((h) => !h.isLocal && Boolean(h.error)).length,
    badgeTone: "destructive",
    render: () => {
      const connectedCount = () => hosts.hosts().filter((h) => h.connectionState === "open").length;
      const totalCount = () => hosts.hosts().length;
      return (
        <div data-remotes-view="" class="flex h-full min-h-0 flex-col overflow-hidden bg-background">
          <header class="safe-top flex shrink-0 items-center gap-2 border-b border-border bg-card/40 px-4 py-2">
            <h2 class="text-sm font-semibold">Hosts</h2>
            <Badge variant="secondary">
              {totalCount() > 1 ? `${connectedCount()}/${totalCount()} connected` : "local"}
            </Badge>
          </header>
          <div class="scroll-touch min-h-0 flex-1 overflow-y-auto p-3.5 lg:p-4">
            <div class="mx-auto max-w-3xl">
              <RemotesPanel hosts={hosts} />
            </div>
          </div>
        </div>
      );
    },
  };
}
