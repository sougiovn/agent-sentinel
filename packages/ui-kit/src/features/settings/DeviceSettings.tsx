import { Show, createSignal, onSettled } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useToasts } from "../../app/toasts";
import { LeashLoader } from "../../components/LeashLoader";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { PushVapidInfo } from "../../daemon/generated/protocol";
import { PROTOCOL_VERSION } from "../../daemon/generated/protocol";
import { usePlatform, type Platform } from "../../platform";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isIos(): boolean {
  if (typeof navigator === "undefined") return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function isStandalone(): boolean {
  if (typeof window === "undefined") return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return nav.standalone === true || window.matchMedia?.("(display-mode: standalone)").matches === true;
}

/** Whether the platform has anything for the "This device" settings group. */
export function hasDeviceSettings(platform: Platform): boolean {
  return Boolean(platform.push || platform.setToken || platform.kind === "pwa");
}

export function SettingsCard(props: { title: string; description?: string; right?: JSX.Element; children?: JSX.Element; id?: string }) {
  return (
    <section data-settings-card={props.id} class="space-y-3 py-6 text-xs first:pt-0 last:pb-0">
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0">
          <h3 class="text-sm font-semibold tracking-tight text-foreground">
            {props.title}
          </h3>
          <Show when={props.description}>{(d) => <p class="mt-0.5 text-xs text-muted-foreground">{d()}</p>}</Show>
        </div>
        {props.right}
      </div>
      {props.children}
    </section>
  );
}

/** Web Push for this device; only where the platform can receive pushes (the PWA). */
export function PushSettings() {
  const platform = usePlatform();
  const daemon = useDaemon();
  const toasts = useToasts();
  const push = platform.push;
  const [info, setInfo] = createSignal<PushVapidInfo | null>(null);
  const [subscribed, setSubscribed] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [notice, setNotice] = createSignal<string | null>(null);
  const supported = () => push?.supported() ?? false;
  const ios = isIos();
  const standalone = isStandalone();

  // Subscriptions belong to the daemon that serves this page, not the active remote host.
  async function load() {
    if (!push) return;
    try {
      const [vapid, sub] = await Promise.all([daemon.localApi.pushVapidKey(), push.subscribed().catch(() => false)]);
      setInfo(vapid);
      setSubscribed(sub);
    } catch (err) {
      toasts.error(message(err));
    }
  }
  onSettled(() => void load());

  async function run(action: () => Promise<string>) {
    setBusy(true);
    setNotice(null);
    try {
      setNotice(await action());
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Show when={push}>
      {(p) => (
        <div class="space-y-4 py-6 first:pt-0 last:pb-0">
          <Show when={ios && !standalone}>
            <div data-ios-install-tip="" class="space-y-1.5 rounded-xl border border-accent-gold/45 bg-accent-gold-soft/50 p-3.5 text-xs">
              <div class="text-sm font-semibold text-action">Install on the Home Screen</div>
              <p class="leading-relaxed text-foreground/90">
                iOS only delivers Web Push to web apps on the Home Screen. In Safari tap <strong>Share</strong>, then{" "}
                <strong>Add to Home Screen</strong>, and open Leash from there.
              </p>
            </div>
          </Show>
          <SettingsCard
            id="push"
            title="Web Push notifications"
            description="Approvals, errors and finished turns, also while the app is closed."
            right={<Badge variant={subscribed() ? "success" : "secondary"}>{subscribed() ? "enabled" : "off"}</Badge>}
          >
            <Show when={info()}>
              {(i) => (
                <div class="text-muted-foreground">
                  Daemon push: {i().enabled ? "ready" : "disabled"} · {i().subscription_count} device
                  {i().subscription_count === 1 ? "" : "s"}
                </div>
              )}
            </Show>
            <Show when={!supported()}>
              <div class="rounded-lg border border-status-waiting/35 bg-status-waiting/10 p-2.5 text-status-waiting">
                Web Push needs HTTPS, a service worker and the Push API{ios && !standalone ? " (add to the Home Screen first)" : ""}.
              </div>
            </Show>
            <Show when={notice()}>
              {(msg) => (
                <div data-push-notice="" class="rounded-lg border border-status-running/35 bg-status-running/10 p-2.5 text-status-running">
                  {msg()}
                </div>
              )}
            </Show>
            <div class="flex flex-wrap gap-2">
              <Show
                when={subscribed()}
                fallback={
                  <UiButton
                    size="lg"
                    class="w-full"
                    disabled={busy() || !supported() || !info()?.enabled}
                    onClick={() =>
                      void run(async () => {
                        const key = info()?.public_key;
                        if (!key) throw new Error("Web Push is not enabled on the daemon (no VAPID key).");
                        await daemon.localApi.pushSubscribe(await p().subscribe(key));
                        setSubscribed(true);
                        await load();
                        return "Push notifications are on for this device.";
                      })
                    }
                  >
                    {busy() ? (
                      <>
                        <LeashLoader class="h-5 w-5" />
                        Subscribing…
                      </>
                    ) : (
                      "Enable push notifications"
                    )}
                  </UiButton>
                }
              >
                <UiButton
                  variant="secondary"
                  size="md"
                  class="flex-1"
                  disabled={busy()}
                  onClick={() =>
                    void run(async () => {
                      const res = await daemon.localApi.pushTest();
                      return `Test sent: ${res.sent} delivered, ${res.failed} failed, ${res.pruned} pruned.`;
                    })
                  }
                >
                  Send test push
                </UiButton>
                <UiButton
                  variant="destructive"
                  size="md"
                  disabled={busy()}
                  onClick={() =>
                    void run(async () => {
                      const endpoint = await p().unsubscribe();
                      // The daemon may have pruned it already; the browser side is gone either way.
                      if (endpoint) await daemon.localApi.pushUnsubscribe({ endpoint }).catch(() => {});
                      setSubscribed(false);
                      await load();
                      return "This device no longer gets push notifications.";
                    })
                  }
                >
                  Unsubscribe
                </UiButton>
              </Show>
            </div>
          </SettingsCard>
        </div>
      )}
    </Show>
  );
}

/** The bearer token for the local daemon, where the platform stores one (the PWA). */
export function TokenSettings() {
  const platform = usePlatform();
  const daemon = useDaemon();
  const toasts = useToasts();
  const [draft, setDraft] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [notice, setNotice] = createSignal<string | null>(null);

  async function save() {
    const token = draft().trim();
    if (!token) return;
    setBusy(true);
    setNotice(null);
    try {
      await daemon.submitToken(token);
      setDraft("");
      setNotice("Token saved; reconnected.");
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function clear() {
    setBusy(true);
    try {
      await daemon.connection.setToken(null);
      daemon.reconnect();
      setNotice("Token cleared.");
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Show when={platform.setToken}>
      <SettingsCard id="token" title="Daemon token" description="Bearer token for the daemon, stored on this device. Leave it empty if the daemon needs none.">
        <input
          type="password"
          name="daemon-token"
          value={draft()}
          onInput={(e) => setDraft(e.currentTarget.value)}
          placeholder="Paste bearer token"
          autocomplete="off"
          class={`${INPUT_CLS} font-mono`}
        />
        <Show when={notice()}>{(m) => <div class="text-status-running">{m()}</div>}</Show>
        <div class="flex gap-2">
          <UiButton size="md" class="flex-1" disabled={busy() || !draft().trim()} onClick={() => void save()}>
            Save token
          </UiButton>
          <UiButton variant="outline" size="md" disabled={busy()} onClick={() => void clear()}>
            Clear
          </UiButton>
        </div>
      </SettingsCard>
    </Show>
  );
}

function InfoRow(props: { label: string; value: string | number | null | undefined }) {
  return (
    <div class="flex justify-between gap-3">
      <span class="shrink-0 text-muted-foreground">{props.label}</span>
      <span class="min-w-0 truncate text-right font-mono text-foreground" title={String(props.value ?? "")}>
        {props.value ?? "—"}
      </span>
    </div>
  );
}

/** The daemon and app facts that help when something doesn't connect. */
export function DaemonInfo(props: { hostId?: string }) {
  const platform = usePlatform();
  const daemon = useDaemon();
  const status = () => daemon.stateFor(props.hostId).status;
  return (
    <SettingsCard id="daemon-info" title="Daemon & app">
      <div class="space-y-1.5">
        <InfoRow label="Host" value={daemon.hostName(props.hostId)} />
        <InfoRow label="Version" value={status()?.version} />
        <InfoRow label="PID" value={status()?.pid} />
        <InfoRow label="Protocol" value={`daemon ${status()?.protocol_version ?? "?"} · app ${PROTOCOL_VERSION}`} />
        <InfoRow label="Leash home" value={status()?.leash_home} />
        <Show when={platform.kind === "pwa"}>
          <InfoRow label="Base path" value={platform.basePath || "/"} />
          <InfoRow label="Display mode" value={isStandalone() ? "standalone app" : "browser tab"} />
        </Show>
      </div>
    </SettingsCard>
  );
}
