import { For, Show, createEffect, createSignal } from "solid-js";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/solid";
import type { RemoteHostStatus, RemoteTransport } from "@sentinel/ui-kit/daemon";
import { LOCAL_HOST_TARGET, localApi, localDaemonOrigin, type ActiveHostTarget } from "../lib/api";
import { Badge, INPUT_CLS, UiButton } from "./ui/primitives";

export function RemotesDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeHostId: string;
  remotes: RemoteHostStatus[];
  onRemotesChanged: (remotes: RemoteHostStatus[]) => void;
  onSelectHost: (host: ActiveHostTarget) => void;
  onError?: (msg: string) => void;
}) {
  const [loading, setLoading] = createSignal(false);
  const [busyHostId, setBusyHostId] = createSignal<string | null>(null);
  const [dialogError, setDialogError] = createSignal<string | null>(null);

  // Add Remote Host form state
  const [showAddForm, setShowAddForm] = createSignal(false);
  const [id, setId] = createSignal("");
  const [name, setName] = createSignal("");
  const [transport, setTransport] = createSignal<RemoteTransport>("ssh_tunnel");
  const [sshTarget, setSshTarget] = createSignal("");
  const [remotePort, setRemotePort] = createSignal("47821");
  const [url, setUrl] = createSignal("");
  const [tokenEnv, setTokenEnv] = createSignal("");
  const [token, setToken] = createSignal("");
  const [submitting, setSubmitting] = createSignal(false);
  const [formError, setFormError] = createSignal<string | null>(null);

  async function refreshRemotes() {
    setLoading(true);
    setDialogError(null);
    try {
      const list = await localApi.listRemotes();
      props.onRemotesChanged(list);
      if (list.length === 0) {
        setShowAddForm(true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setDialogError(msg);
      props.onError?.(msg);
    } finally {
      setLoading(false);
    }
  }

  createEffect(
    () => props.open,
    (isOpen) => {
      if (isOpen) {
        setDialogError(null);
        setFormError(null);
        void refreshRemotes();
      }
    },
  );

  function handleSwitchLocal() {
    props.onSelectHost({ ...LOCAL_HOST_TARGET });
    props.onOpenChange(false);
  }

  async function handleUseRemote(remote: RemoteHostStatus) {
    setBusyHostId(remote.id);
    setDialogError(null);
    try {
      let current = remote;
      if (!current.connected || !current.effective_url) {
        current = await localApi.connectRemote(remote.id);
      }
      if (!current.effective_url) {
        throw new Error(current.error ?? `Remote host "${remote.name}" has no active endpoint URL`);
      }
      const tokRes = await localApi.remoteToken(remote.id);
      const list = await localApi.listRemotes().catch(() => null);
      if (list) props.onRemotesChanged(list);
      props.onSelectHost({
        id: current.id,
        name: current.name,
        baseUrl: current.effective_url,
        token: tokRes.token ?? null,
      });
      props.onOpenChange(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setDialogError(msg);
      props.onError?.(msg);
    } finally {
      setBusyHostId(null);
    }
  }

  async function handleConnectRemote(remoteId: string) {
    setBusyHostId(remoteId);
    setDialogError(null);
    try {
      await localApi.connectRemote(remoteId);
      const list = await localApi.listRemotes();
      props.onRemotesChanged(list);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setDialogError(msg);
    } finally {
      setBusyHostId(null);
    }
  }

  async function handleDisconnectRemote(remoteId: string) {
    setBusyHostId(remoteId);
    setDialogError(null);
    try {
      await localApi.disconnectRemote(remoteId);
      if (props.activeHostId === remoteId) {
        props.onSelectHost({ ...LOCAL_HOST_TARGET });
      }
      const list = await localApi.listRemotes();
      props.onRemotesChanged(list);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setDialogError(msg);
    } finally {
      setBusyHostId(null);
    }
  }

  async function handleDeleteRemote(remoteId: string) {
    setBusyHostId(remoteId);
    setDialogError(null);
    try {
      await localApi.deleteRemote(remoteId);
      if (props.activeHostId === remoteId) {
        props.onSelectHost({ ...LOCAL_HOST_TARGET });
      }
      const list = await localApi.listRemotes();
      props.onRemotesChanged(list);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setDialogError(msg);
    } finally {
      setBusyHostId(null);
    }
  }

  async function handleAddSubmit(e: Event) {
    e.preventDefault();
    setFormError(null);

    const slug = id().trim();
    const displayName = name().trim();
    const mode = transport();
    const portNum = Number.parseInt(remotePort().trim() || "47821", 10);

    if (!slug) {
      setFormError("Host ID (slug) is required, e.g. my-server.");
      return;
    }
    if (!/^[a-zA-Z0-9._-]+$/.test(slug)) {
      setFormError("Host ID may only contain letters, digits, dots, underscores, and hyphens.");
      return;
    }
    if (slug.toLowerCase() === "local") {
      setFormError('"local" is reserved for the local control daemon.');
      return;
    }
    if (!displayName) {
      setFormError("Display name is required.");
      return;
    }
    if (mode === "ssh_tunnel") {
      if (!sshTarget().trim()) {
        setFormError("SSH target is required for SSH tunnel hosts (e.g. me@my-server).");
        return;
      }
      if (!Number.isFinite(portNum) || portNum < 1 || portNum > 65535) {
        setFormError("Remote daemon port must be a valid TCP port (1–65535).");
        return;
      }
    } else if (!url().trim()) {
      setFormError("Daemon URL is required for Tailscale / HTTP hosts.");
      return;
    }

    setSubmitting(true);
    try {
      await localApi.upsertRemote({
        id: slug,
        name: displayName,
        transport: mode,
        url: mode === "http" ? url().trim() : null,
        sshTarget: mode === "ssh_tunnel" ? sshTarget().trim() : null,
        remotePort: Number.isFinite(portNum) ? portNum : 47821,
        tokenEnv: tokenEnv().trim() || null,
        token: token().trim() || null,
      });
      const list = await localApi.listRemotes();
      props.onRemotesChanged(list);
      setId("");
      setName("");
      setSshTarget("");
      setRemotePort("47821");
      setUrl("");
      setTokenEnv("");
      setToken("");
      setShowAddForm(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={props.open} onOpenChange={(o) => props.onOpenChange(o)}>
      <DialogBackdrop class="fixed inset-0 z-40 bg-black/70 backdrop-blur-xs" />
      <DialogContent class="fixed left-1/2 top-1/2 z-50 flex max-h-[86vh] w-[94vw] max-w-2xl -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-2xl">
        {/* Header */}
        <div class="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <DialogTitle class="text-sm font-semibold">Hosts & Remote Daemons</DialogTitle>
              <Badge variant={props.activeHostId === "local" ? "secondary" : "warning"}>
                {props.activeHostId === "local" ? "Local Active" : `Remote: ${props.activeHostId}`}
              </Badge>
            </div>
            <DialogDescription class="mt-0.5 text-xs text-muted-foreground">
              Switch between your local control daemon and remote Sentinel daemons over SSH tunnels
              or Tailscale/HTTP.
            </DialogDescription>
          </div>
          <div class="flex shrink-0 items-center gap-1.5">
            <UiButton
              size="sm"
              variant="outline"
              disabled={loading()}
              onClick={() => void refreshRemotes()}
            >
              {loading() ? "Refreshing…" : "Refresh"}
            </UiButton>
            <DialogClose class="inline-flex h-7 items-center rounded-md border border-border px-2.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer">
              Close
            </DialogClose>
          </div>
        </div>

        <Show when={dialogError()}>
          {(err) => (
            <div class="flex shrink-0 items-center justify-between border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-300">
              <span>{err()}</span>
              <button
                type="button"
                class="text-red-200 underline hover:text-white cursor-pointer"
                onClick={() => setDialogError(null)}
              >
                dismiss
              </button>
            </div>
          )}
        </Show>

        {/* Scrollable Body */}
        <div class="flex-1 space-y-4 overflow-y-auto p-4 text-xs">
          {/* Local Daemon Card */}
          <div
            class={[
              "rounded-lg border p-3.5 transition-colors",
              props.activeHostId === "local"
                ? "border-emerald-500/40 bg-emerald-500/5"
                : "border-border bg-background/60",
            ]}
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="min-w-0 space-y-1">
                <div class="flex items-center gap-2">
                  <span class="h-2 w-2 rounded-full bg-emerald-400" />
                  <span class="text-sm font-semibold text-foreground">Local Daemon</span>
                  <Badge variant="secondary">control host</Badge>
                  <Show when={props.activeHostId === "local"}>
                    <Badge variant="success">Active</Badge>
                  </Show>
                </div>
                <p class="font-mono text-[11px] text-muted-foreground">
                  {localDaemonOrigin()} · always manages remote tunnels & host configuration
                </p>
              </div>
              <Show when={props.activeHostId !== "local"}>
                <UiButton size="sm" variant="default" onClick={handleSwitchLocal}>
                  Switch to Local
                </UiButton>
              </Show>
            </div>
          </div>

          {/* Configured Remote Hosts */}
          <div class="space-y-2">
            <div class="flex items-center justify-between">
              <span class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Remote Hosts ({props.remotes.length})
              </span>
              <UiButton
                size="sm"
                variant={showAddForm() ? "secondary" : "outline"}
                onClick={() => {
                  setFormError(null);
                  setShowAddForm((v) => !v);
                }}
              >
                {showAddForm() ? "Hide Add Form" : "+ Add Remote Host"}
              </UiButton>
            </div>

            <Show
              when={props.remotes.length > 0}
              fallback={
                <div class="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                  No remote hosts configured yet. Add a remote VPS over SSH tunnel or Tailscale/HTTP
                  below.
                </div>
              }
            >
              <div class="space-y-2.5">
                <For each={props.remotes} keyed={(r) => r.id}>
                  {(remote) => {
                    const isActive = () => props.activeHostId === remote().id;
                    const isBusy = () => busyHostId() === remote().id;

                    return (
                      <div
                        class={[
                          "rounded-lg border p-3.5 space-y-2.5 transition-colors",
                          isActive()
                            ? "border-amber-500/50 bg-amber-500/5"
                            : "border-border bg-background/60",
                        ]}
                      >
                        <div class="flex flex-wrap items-start justify-between gap-2">
                          <div class="min-w-0 flex-1 space-y-1">
                            <div class="flex flex-wrap items-center gap-1.5">
                              <span
                                class={[
                                  "h-2 w-2 shrink-0 rounded-full",
                                  remote().connected ? "bg-emerald-400" : "bg-red-400",
                                ]}
                                title={remote().connected ? "Connected" : "Disconnected"}
                              />
                              <span class="text-sm font-semibold text-foreground">
                                {remote().name}
                              </span>
                              <span class="font-mono text-[11px] text-muted-foreground">
                                ({remote().id})
                              </span>
                              <Badge
                                variant={remote().transport === "ssh_tunnel" ? "info" : "secondary"}
                              >
                                {remote().transport === "ssh_tunnel"
                                  ? "SSH Tunnel"
                                  : "Tailscale / HTTP"}
                              </Badge>
                              <Show when={remote().has_token}>
                                <Badge variant="secondary">auth token</Badge>
                              </Show>
                              <Show when={remote().daemon_version}>
                                {(ver) => <Badge variant="secondary">v{ver()}</Badge>}
                              </Show>
                              <Show when={isActive()}>
                                <Badge variant="warning">Active</Badge>
                              </Show>
                            </div>

                            <div class="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] text-muted-foreground">
                              <Show when={remote().effective_url}>
                                {(u) => <span class="text-sky-300/90">{u()}</span>}
                              </Show>
                              <Show when={remote().ssh_target}>
                                {(ssh) => (
                                  <span>
                                    ssh {ssh()} → :{remote().remote_port}
                                    <Show when={remote().local_tunnel_port}>
                                      {(lp) => ` (local :${lp()})`}
                                    </Show>
                                  </span>
                                )}
                              </Show>
                            </div>

                            <Show when={remote().connected}>
                              <div class="flex flex-wrap items-center gap-2 pt-0.5 text-[11px] text-muted-foreground">
                                <span class="rounded bg-muted px-1.5 py-0.5 font-mono">
                                  {remote().sessions} sessions
                                </span>
                                <span class="rounded bg-muted px-1.5 py-0.5 font-mono">
                                  {remote().terminals} terminals
                                </span>
                                <span class="rounded bg-muted px-1.5 py-0.5 font-mono">
                                  {remote().prs} PRs
                                </span>
                              </div>
                            </Show>
                          </div>

                          <div class="flex shrink-0 flex-wrap items-center gap-1.5">
                            <Show when={!isActive()}>
                              <UiButton
                                size="sm"
                                variant="default"
                                disabled={isBusy()}
                                onClick={() => void handleUseRemote(remote())}
                              >
                                {isBusy() ? "Connecting…" : "Use Host"}
                              </UiButton>
                            </Show>
                            <Show
                              when={remote().connected && remote().transport === "ssh_tunnel"}
                              fallback={
                                <UiButton
                                  size="sm"
                                  variant="outline"
                                  disabled={isBusy()}
                                  onClick={() => void handleConnectRemote(remote().id)}
                                >
                                  {remote().connected ? "Re-probe" : "Connect"}
                                </UiButton>
                              }
                            >
                              <UiButton
                                size="sm"
                                variant="outline"
                                disabled={isBusy()}
                                onClick={() => void handleDisconnectRemote(remote().id)}
                              >
                                Disconnect
                              </UiButton>
                            </Show>
                            <UiButton
                              size="sm"
                              variant="ghost"
                              disabled={isBusy()}
                              title="Remove remote host configuration"
                              onClick={() => void handleDeleteRemote(remote().id)}
                              class="text-red-400 hover:bg-red-500/15 hover:text-red-300"
                            >
                              Delete
                            </UiButton>
                          </div>
                        </div>

                        <Show when={remote().error}>
                          {(err) => (
                            <div class="rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 font-mono text-[11px] text-red-300">
                              {err()}
                            </div>
                          )}
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </div>
            </Show>
          </div>

          {/* Collapsible Add Remote Host Form */}
          <Show when={showAddForm()}>
            <form
              onSubmit={(e) => void handleAddSubmit(e)}
              class="space-y-3 rounded-lg border border-border bg-muted/30 p-4"
            >
              <div class="flex items-center justify-between">
                <h3 class="text-xs font-semibold text-foreground">Add Remote Host</h3>
                <span class="text-[11px] text-muted-foreground">
                  Saved in local daemon config
                </span>
              </div>

              <Show when={formError()}>
                {(err) => (
                  <div class="rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-300">
                    {err()}
                  </div>
                )}
              </Show>

              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label class="mb-1 block font-medium text-muted-foreground">
                    Host ID (slug)
                  </label>
                  <input
                    type="text"
                    value={id()}
                    onInput={(e) => setId(e.currentTarget.value)}
                    placeholder="my-server"
                    class={`${INPUT_CLS} font-mono`}
                  />
                </div>
                <div>
                  <label class="mb-1 block font-medium text-muted-foreground">Display Name</label>
                  <input
                    type="text"
                    value={name()}
                    onInput={(e) => setName(e.currentTarget.value)}
                    placeholder="My server"
                    class={INPUT_CLS}
                  />
                </div>
              </div>

              {/* Transport Selector */}
              <div>
                <label class="mb-1.5 block font-medium text-muted-foreground">Transport</label>
                <div class="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setTransport("ssh_tunnel")}
                    class={[
                      "flex flex-col gap-0.5 rounded-md border px-3 py-2 text-left transition-colors cursor-pointer",
                      transport() === "ssh_tunnel"
                        ? "border-primary bg-accent text-foreground"
                        : "border-border bg-background text-muted-foreground hover:bg-muted",
                    ]}
                  >
                    <span class="font-medium text-foreground">SSH Tunnel</span>
                    <span class="text-[10px] text-muted-foreground">
                      Local port forward via ssh -L
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setTransport("http")}
                    class={[
                      "flex flex-col gap-0.5 rounded-md border px-3 py-2 text-left transition-colors cursor-pointer",
                      transport() === "http"
                        ? "border-primary bg-accent text-foreground"
                        : "border-border bg-background text-muted-foreground hover:bg-muted",
                    ]}
                  >
                    <span class="font-medium text-foreground">Tailscale / HTTP</span>
                    <span class="text-[10px] text-muted-foreground">
                      Direct HTTPS or Tailscale URL
                    </span>
                  </button>
                </div>
              </div>

              <Show
                when={transport() === "ssh_tunnel"}
                fallback={
                  <div>
                    <label class="mb-1 block font-medium text-muted-foreground">
                      Remote Daemon URL
                    </label>
                    <input
                      type="text"
                      value={url()}
                      onInput={(e) => setUrl(e.currentTarget.value)}
                      placeholder="https://my-host.my-tailnet.ts.net/apps/sentinel"
                      class={`${INPUT_CLS} font-mono`}
                    />
                  </div>
                }
              >
                <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div class="sm:col-span-2">
                    <label class="mb-1 block font-medium text-muted-foreground">SSH Target</label>
                    <input
                      type="text"
                      value={sshTarget()}
                      onInput={(e) => setSshTarget(e.currentTarget.value)}
                      placeholder="me@my-server"
                      class={`${INPUT_CLS} font-mono`}
                    />
                  </div>
                  <div>
                    <label class="mb-1 block font-medium text-muted-foreground">Remote Port</label>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={remotePort()}
                      onInput={(e) => setRemotePort(e.currentTarget.value)}
                      placeholder="47821"
                      class={`${INPUT_CLS} font-mono`}
                    />
                  </div>
                </div>
              </Show>

              {/* Auth Section */}
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label class="mb-1 block font-medium text-muted-foreground">
                    Token Env Var (recommended)
                  </label>
                  <input
                    type="text"
                    value={tokenEnv()}
                    onInput={(e) => setTokenEnv(e.currentTarget.value)}
                    placeholder="SENTINEL_REMOTE_TOKEN"
                    class={`${INPUT_CLS} font-mono`}
                  />
                </div>
                <div>
                  <label class="mb-1 block font-medium text-muted-foreground">
                    Inline Token (optional)
                  </label>
                  <input
                    type="password"
                    value={token()}
                    onInput={(e) => setToken(e.currentTarget.value)}
                    placeholder="Optional bearer token"
                    class={`${INPUT_CLS} font-mono`}
                  />
                </div>
              </div>

              <div class="flex items-center justify-end gap-2 pt-1">
                <UiButton
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setFormError(null);
                    setShowAddForm(false);
                  }}
                >
                  Cancel
                </UiButton>
                <UiButton type="submit" size="sm" variant="default" disabled={submitting()}>
                  {submitting() ? "Saving…" : "Save Remote Host"}
                </UiButton>
              </div>
            </form>
          </Show>
        </div>
      </DialogContent>
    </Dialog>
  );
}
