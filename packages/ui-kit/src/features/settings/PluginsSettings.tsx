import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import { useToasts } from "../../app/toasts";
import { LeashLoader } from "../../components/LeashLoader";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { PluginInfo, TailscaleStatus } from "../../daemon/generated/protocol";
import { encodeQrMatrix, qrSvgPath } from "../../lib/qr";
import { usePlatform } from "../../platform";
import { SettingsCard } from "./DeviceSettings";
import { validateTailscaleHostname } from "./fields";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseAllowedUsersInput(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function PluginsSettings() {
  const daemon = useDaemon();
  const platform = usePlatform();
  const toasts = useToasts();

  const [plugins, setPlugins] = createSignal<PluginInfo[]>([]);
  const [ts, setTs] = createSignal<TailscaleStatus | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [busyAction, setBusyAction] = createSignal<string | null>(null);

  const [hostnameDraft, setHostnameDraft] = createSignal("");
  const [allowedUsersDraft, setAllowedUsersDraft] = createSignal("");
  const [authKeyDraft, setAuthKeyDraft] = createSignal("");
  const [showAuthKey, setShowAuthKey] = createSignal(false);
  const [showQr, setShowQr] = createSignal(false);
  const [draftTouched, setDraftTouched] = createSignal(false);
  const [actionError, setActionError] = createSignal<string | null>(null);

  async function refresh(syncDraft = false) {
    try {
      const [pluginList, tsStatus] = await Promise.all([
        daemon.api.listPlugins().catch(() => [] as PluginInfo[]),
        daemon.api.tailscaleStatus().catch(() => null),
      ]);
      setPlugins(pluginList);
      setTs(tsStatus);
      if (tsStatus && (syncDraft || !draftTouched())) {
        setHostnameDraft(tsStatus.hostname ?? "");
        setAllowedUsersDraft((tsStatus.allowed_users ?? []).join(", "));
      }
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setLoading(false);
    }
  }

  onSettled(() => {
    void refresh(true);
    return daemon.onEvent((ev) => {
      if (ev.type === "plugins_changed") void refresh(false);
    });
  });

  const hostnameError = createMemo(() => {
    const val = hostnameDraft().trim();
    if (!val) return null;
    return validateTailscaleHostname(val);
  });

  const canConnect = createMemo(() => {
    const val = hostnameDraft().trim();
    return val.length > 0 && validateTailscaleHostname(val) === null && !busyAction();
  });

  const qrData = createMemo(() => {
    const url = ts()?.url;
    if (!url) return null;
    const matrix = encodeQrMatrix(url);
    return matrix ? qrSvgPath(matrix) : null;
  });

  const extraPlugins = createMemo(() => plugins().filter((p) => p.id !== "tailscale"));

  async function runAction(name: string, fn: () => Promise<void>) {
    setBusyAction(name);
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      const msg = message(err);
      setActionError(msg);
      toasts.error(msg);
    } finally {
      setBusyAction(null);
    }
  }

  async function installTailscale() {
    await runAction("install", async () => {
      await daemon.api.installPlugin("tailscale");
      await refresh(true);
      toasts.push({ tone: "success", title: "Tailscale plugin installed." });
    });
  }

  async function uninstallTailscale() {
    await runAction("uninstall", async () => {
      await daemon.api.uninstallPlugin("tailscale");
      setShowQr(false);
      await refresh(true);
      toasts.push({ tone: "info", title: "Tailscale plugin uninstalled." });
    });
  }

  async function connectTailscale(e?: Event) {
    e?.preventDefault();
    const host = hostnameDraft().trim().toLowerCase();
    const err = validateTailscaleHostname(host);
    if (err) {
      setActionError(err);
      return;
    }
    await runAction("connect", async () => {
      const next = await daemon.api.tailscaleConnect({
        hostname: host,
        auth_key: authKeyDraft().trim() || null,
        allowed_users: parseAllowedUsersInput(allowedUsersDraft()),
      });
      setTs(next);
      setAuthKeyDraft("");
      setDraftTouched(false);
      await refresh(true);
    });
  }

  async function disconnectTailscale(clearState = false) {
    await runAction(clearState ? "logout" : "disconnect", async () => {
      const next = await daemon.api.tailscaleDisconnect({ clear_state: clearState });
      setTs(next);
      setShowQr(false);
      await refresh(false);
    });
  }

  const stateBadge = () => {
    const cur = ts();
    if (!cur || !cur.installed) return <Badge variant="secondary">not installed</Badge>;
    switch (cur.state) {
      case "running":
        return <Badge variant="success">connected</Badge>;
      case "needs_login":
        return <Badge variant="warning">sign-in required</Badge>;
      case "starting":
        return <Badge variant="secondary">starting…</Badge>;
      case "error":
        return <Badge variant="destructive">error</Badge>;
      default:
        return <Badge variant="secondary">stopped</Badge>;
    }
  };

  return (
    <>
      <SettingsCard
        id="tailscale-plugin"
        title="Tailscale device (opt-in plugin)"
        description="Join your tailnet as a dedicated Leash device with automatic HTTPS (port 443) and zero-token Tailscale identity auth. Nothing is bundled in the core daemon until you install the sidecar."
        right={stateBadge()}
      >
        <Show
          when={!loading()}
          fallback={
            <div class="flex items-center gap-2 text-muted-foreground">
              <LeashLoader class="h-5 w-5" />
              <span>Checking sidecar plugin status…</span>
            </div>
          }
        >
          <Show when={actionError() || ts()?.error}>
            {(err) => (
              <div
                role="alert"
                data-tailscale-error=""
                class="rounded-lg border border-status-error/35 bg-status-error/10 p-2.5 text-xs text-status-error"
              >
                {err()}
              </div>
            )}
          </Show>

          <Show
            when={ts()?.installed}
            fallback={
              <div class="space-y-3">
                <p class="leading-relaxed text-muted-foreground">
                  Installs <code class="font-mono text-foreground">leash-plugin-tailscale</code> into{" "}
                  <code class="font-mono text-foreground">$LEASH_HOME/plugins/tailscale/</code> after verifying its
                  SHA-256 checksum. You can remove it at any time.
                </p>
                <div class="flex flex-wrap items-center gap-2">
                  <UiButton
                    size="md"
                    disabled={busyAction() !== null}
                    onClick={() => void installTailscale()}
                  >
                    {busyAction() === "install" ? (
                      <>
                        <LeashLoader class="h-4 w-4" />
                        Installing plugin…
                      </>
                    ) : (
                      <>
                        <PhosphorIcon name="puzzle-piece" class="h-4 w-4" />
                        Install Tailscale plugin
                      </>
                    )}
                  </UiButton>
                </div>
              </div>
            }
          >
            <Show when={ts()?.state === "needs_login" && ts()?.auth_url}>
              {(authUrl) => (
                <div
                  data-tailscale-auth-banner=""
                  class="space-y-2.5 rounded-xl border border-accent-gold/45 bg-accent-gold-soft/40 p-3.5"
                >
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-xs font-semibold text-foreground">Authenticate this Leash device in Tailscale</span>
                    <LeashLoader class="h-4 w-4" />
                  </div>
                  <p class="text-xs leading-relaxed text-muted-foreground">
                    Open the Tailscale login page to authorize <code class="font-mono text-foreground">{ts()?.hostname}</code>{" "}
                    on your tailnet. This card updates automatically once approved.
                  </p>
                  <div class="flex flex-wrap gap-2">
                    <UiButton
                      size="md"
                      onClick={() => void platform.openExternal(authUrl())}
                    >
                      <PhosphorIcon name="arrow-square-out" class="h-4 w-4" />
                      Sign in with Tailscale
                    </UiButton>
                    <UiButton
                      variant="outline"
                      size="md"
                      onClick={() => {
                        void platform.copyText(authUrl());
                        toasts.push({ tone: "info", title: "Copied Tailscale login URL." });
                      }}
                    >
                      Copy login link
                    </UiButton>
                  </div>
                </div>
              )}
            </Show>

            <Show when={ts()?.state === "running" && ts()?.url}>
              {(liveUrl) => (
                <div
                  data-tailscale-connected=""
                  class="space-y-3 rounded-xl border border-status-running/35 bg-status-running/10 p-3.5"
                >
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="min-w-0">
                      <div class="text-[11px] font-medium text-muted-foreground">Tailnet HTTPS URL (zero-token PWA & remote host)</div>
                      <div data-tailscale-url="" class="truncate font-mono text-sm font-semibold text-foreground">
                        {liveUrl()}
                      </div>
                    </div>
                    <div class="flex flex-wrap gap-1.5">
                      <UiButton
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          void platform.copyText(liveUrl());
                          toasts.push({ tone: "info", title: "Copied Tailscale URL." });
                        }}
                      >
                        <PhosphorIcon name="copy" class="h-3.5 w-3.5" />
                        Copy URL
                      </UiButton>
                      <UiButton
                        variant="outline"
                        size="sm"
                        onClick={() => void platform.openExternal(liveUrl())}
                      >
                        <PhosphorIcon name="arrow-square-out" class="h-3.5 w-3.5" />
                        Open
                      </UiButton>
                      <Show when={qrData()}>
                        <UiButton
                          variant="outline"
                          size="sm"
                          onClick={() => setShowQr((v) => !v)}
                        >
                          {showQr() ? "Hide QR" : "QR code"}
                        </UiButton>
                      </Show>
                    </div>
                  </div>

                  <Show when={showQr() && qrData()}>
                    {(qr) => (
                      <div class="flex flex-col items-center gap-2 rounded-lg border border-border bg-white p-3 text-black sm:flex-row sm:items-start">
                        <svg
                          data-tailscale-qr=""
                          viewBox={qr().viewBox}
                          shape-rendering="crispEdges"
                          class="h-36 w-36 shrink-0"
                          role="img"
                          aria-label={`QR code for ${liveUrl()}`}
                        >
                          <rect width="100%" height="100%" fill="#ffffff" />
                          <path d={qr().d} fill="#000000" />
                        </svg>
                        <p class="text-xs leading-relaxed text-neutral-700">
                          Scan with your phone camera while connected to Tailscale to open Leash over HTTPS and add it
                          to your Home Screen — no bearer token required.
                        </p>
                      </div>
                    )}
                  </Show>

                  <div class="grid grid-cols-1 gap-1.5 text-xs sm:grid-cols-2">
                    <div class="text-muted-foreground">
                      Owner:{" "}
                      <span class="font-mono text-foreground">{ts()?.owner_login ?? "tailnet owner"}</span>
                    </div>
                    <div class="text-muted-foreground">
                      PWA bundle:{" "}
                      <span class={ts()?.pwa_ready ? "font-medium text-status-running" : "text-status-waiting"}>
                        {ts()?.pwa_ready ? "ready" : "not built (apps/pwa-ui/dist)"}
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </Show>

            <form onSubmit={(e) => void connectTailscale(e)} class="space-y-3">
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label class="block">
                  <span class="mb-1 block text-xs font-medium text-muted-foreground">
                    Device hostname <span class="text-status-error">*</span>
                  </span>
                  <input
                    type="text"
                    name="tailscale-hostname"
                    value={hostnameDraft()}
                    onInput={(e) => {
                      setDraftTouched(true);
                      setHostnameDraft(e.currentTarget.value);
                    }}
                    placeholder="e.g. my-leash or leash-vps"
                    autocapitalize="off"
                    spellcheck={false}
                    class={`${INPUT_CLS} font-mono`}
                  />
                  <Show
                    when={hostnameError()}
                    fallback={
                      <span class="mt-1 block text-[11px] text-muted-foreground">
                        Becomes <code class="font-mono">&lt;hostname&gt;.&lt;tailnet&gt;.ts.net</code>. Choose a unique name per machine.
                      </span>
                    }
                  >
                    {(err) => <span class="mt-1 block text-[11px] text-status-error">{err()}</span>}
                  </Show>
                </label>

                <label class="block">
                  <span class="mb-1 block text-xs font-medium text-muted-foreground">
                    Additional allowed tailnet logins (optional)
                  </span>
                  <input
                    type="text"
                    name="tailscale-allowed-users"
                    value={allowedUsersDraft()}
                    onInput={(e) => {
                      setDraftTouched(true);
                      setAllowedUsersDraft(e.currentTarget.value);
                    }}
                    placeholder="owner only by default (comma-separated)"
                    autocapitalize="off"
                    spellcheck={false}
                    class={`${INPUT_CLS} font-mono`}
                  />
                  <span class="mt-1 block text-[11px] text-muted-foreground">
                    Your own Tailscale login is allowed automatically.
                  </span>
                </label>
              </div>

              <div>
                <button
                  type="button"
                  data-tailscale-toggle-authkey=""
                  onClick={() => setShowAuthKey((v) => !v)}
                  class="cursor-pointer text-[11px] font-medium text-muted-foreground underline hover:text-foreground"
                >
                  {showAuthKey() ? "Hide headless auth key" : "Use a one-off Tailscale auth key (headless VPS)…"}
                </button>
                <Show when={showAuthKey()}>
                  <div class="mt-2">
                    <input
                      type="password"
                      name="tailscale-auth-key"
                      value={authKeyDraft()}
                      onInput={(e) => setAuthKeyDraft(e.currentTarget.value)}
                      placeholder="tskey-auth-… (passed in memory only, never saved to config.json)"
                      autocomplete="off"
                      class={`${INPUT_CLS} font-mono`}
                    />
                  </div>
                </Show>
              </div>

              <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div class="flex flex-wrap gap-2">
                  <UiButton
                    type="submit"
                    size="md"
                    disabled={!canConnect()}
                  >
                    {busyAction() === "connect" ? (
                      <>
                        <LeashLoader class="h-4 w-4" />
                        Starting…
                      </>
                    ) : ts()?.state === "running" || ts()?.state === "needs_login" ? (
                      "Apply & reconnect"
                    ) : (
                      "Connect to Tailscale"
                    )}
                  </UiButton>

                  <Show when={ts()?.state !== "stopped" || ts()?.enabled}>
                    <UiButton
                      type="button"
                      variant="secondary"
                      size="md"
                      disabled={busyAction() !== null}
                      onClick={() => void disconnectTailscale(false)}
                    >
                      Disconnect
                    </UiButton>
                  </Show>
                </div>

                <Show when={ts()?.install_source === "managed"}>
                  <UiButton
                    type="button"
                    variant="destructive"
                    size="sm"
                    disabled={busyAction() !== null}
                    onClick={() => void uninstallTailscale()}
                  >
                    {busyAction() === "uninstall" ? "Removing…" : "Uninstall plugin"}
                  </UiButton>
                </Show>
              </div>
            </form>

            <div class="text-[11px] text-muted-foreground">
              Plugin binary:{" "}
              <code class="font-mono text-foreground">{ts()?.binary_path ?? "leash-plugin-tailscale"}</code>
              <Show when={ts()?.version}>{(v) => <> · v{v()}</>}</Show>
            </div>
          </Show>
        </Show>
      </SettingsCard>

      <Show when={extraPlugins().length > 0}>
        <SettingsCard id="other-plugins" title="Other sidecar plugins">
          <div class="space-y-2">
            <For each={extraPlugins()}>
              {(p) => (
                <div class="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2">
                  <div class="min-w-0">
                    <div class="text-xs font-semibold text-foreground">{p.name}</div>
                    <div class="truncate text-[11px] text-muted-foreground">{p.description}</div>
                  </div>
                  <Badge variant={p.installed ? "success" : "secondary"}>
                    {p.installed ? "installed" : "not installed"}
                  </Badge>
                </div>
              )}
            </For>
          </div>
        </SettingsCard>
      </Show>
    </>
  );
}
