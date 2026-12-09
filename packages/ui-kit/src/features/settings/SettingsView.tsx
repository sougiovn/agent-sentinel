import { For, Show, createMemo, createSignal, createStore, onSettled, snapshot } from "solid-js";
import { Badge, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { SentinelConfig } from "../../daemon/generated/protocol";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { usePlatform } from "../../platform";
import { AgentsMuxStatus } from "./AgentsMuxStatus";
import { ConfigFieldInput } from "./ConfigField";
import { DaemonInfo, PushSettings, TokenSettings, hasDeviceSettings } from "./DeviceSettings";
import {
  CONFIG_GROUPS,
  fieldForError,
  getConfigValue,
  groupOfField,
  setConfigValue,
  type ConfigGroupId,
} from "./fields";

type GroupId = ConfigGroupId | "device";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The daemon's configuration, grouped General / Agents & Mux / Pull requests / Tickets / Routines /
 * Notifications, plus "This device" where the platform has push or a stored token. Groups are
 * a sidebar on wide screens and a chip strip on narrow ones. A rejected save shows the daemon's
 * message next to the field it names. The Agents & Mux group also carries the runtime diagnostics
 * and multiplexer power-ups.
 */
export function SettingsView() {
  const daemon = useDaemon();
  const platform = usePlatform();
  const bp = useBreakpoint();
  const [state, setState] = createStore<{ cfg: SentinelConfig | null }>({ cfg: null });
  const [group, setGroup] = createSignal<GroupId>("general");
  const [loading, setLoading] = createSignal(true);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [reloading, setReloading] = createSignal(false);
  const [dirty, setDirty] = createSignal(false);
  const [notice, setNotice] = createSignal<{ kind: "success" | "error"; text: string } | null>(null);
  const [fieldError, setFieldError] = createSignal<{ path: string; text: string } | null>(null);

  const groups = createMemo(() => {
    const list: Array<{ id: GroupId; label: string }> = CONFIG_GROUPS.map((g) => ({ id: g.id, label: g.label }));
    if (hasDeviceSettings(platform)) list.push({ id: "device", label: "This device" });
    return list;
  });
  const activeGroup = createMemo(() => CONFIG_GROUPS.find((g) => g.id === group()) ?? null);
  const configError = () => daemon.state.status?.config_error ?? null;

  async function load() {
    setLoading(true);
    setLoadError(null);
    try {
      const cfg = await daemon.api.getConfig();
      setState((s) => {
        s.cfg = cfg;
      });
      setDirty(false);
    } catch (err) {
      setLoadError(message(err));
    } finally {
      setLoading(false);
    }
  }
  onSettled(() => void load());

  function change(path: string, value: unknown) {
    setState((s) => {
      if (s.cfg) setConfigValue(s.cfg, path, value);
    });
    setDirty(true);
    setNotice(null);
    if (fieldError()?.path === path) setFieldError(null);
  }

  async function save() {
    const plain = snapshot(state).cfg;
    if (!plain) return;
    setSaving(true);
    setNotice(null);
    setFieldError(null);
    try {
      // Remote hosts and New Session presets are edited elsewhere while this form is open;
      // keep the daemon's copies.
      const latest = await daemon.api.getConfig().catch(() => null);
      await daemon.api.putConfig({
        ...plain,
        remotes: latest?.remotes ?? plain.remotes,
        sessionPresets: latest?.sessionPresets ?? plain.sessionPresets,
      });
      setDirty(false);
      setNotice({ kind: "success", text: "Configuration saved and applied." });
      void Promise.all([daemon.refreshStatus(), daemon.refreshRepos(), daemon.refreshRoutines()]);
    } catch (err) {
      const text = message(err);
      const field = fieldForError(text);
      if (field) {
        setFieldError({ path: field.path, text });
        const owner = groupOfField(field.path);
        if (owner) setGroup(owner);
      }
      setNotice({ kind: "error", text });
    } finally {
      setSaving(false);
    }
  }

  async function reload() {
    setReloading(true);
    setNotice(null);
    setFieldError(null);
    try {
      const res = await daemon.api.reloadConfig();
      if (!res.ok) {
        setNotice({ kind: "error", text: res.error ?? "Reload failed" });
        return;
      }
      await load();
      void daemon.refreshStatus();
      setNotice({ kind: "success", text: "Reloaded the configuration from disk." });
    } catch (err) {
      setNotice({ kind: "error", text: message(err) });
    } finally {
      setReloading(false);
    }
  }

  const groupButton = (g: { id: GroupId; label: string }, vertical: boolean) => (
    <button
      type="button"
      data-settings-group={g.id}
      aria-current={group() === g.id ? "page" : undefined}
      onClick={() => setGroup(g.id)}
      class={[
        "shrink-0 cursor-pointer touch-manipulation font-medium transition-colors",
        vertical ? "w-full rounded-md px-2.5 py-1.5 text-left text-xs" : "rounded-full border px-3 py-1.5 text-xs",
        group() === g.id
          ? vertical
            ? "bg-accent text-foreground"
            : "border-primary bg-accent text-foreground"
          : vertical
            ? "text-muted-foreground hover:bg-muted hover:text-foreground"
            : "border-border bg-background text-muted-foreground",
      ].join(" ")}
    >
      {g.label}
    </button>
  );

  const saveButtons = () => (
    <>
      <UiButton variant="outline" size="sm" disabled={reloading() || saving()} onClick={() => void reload()}>
        {reloading() ? "Reloading…" : "Reload"}
      </UiButton>
      <UiButton size="sm" disabled={saving() || !state.cfg || !dirty()} onClick={() => void save()}>
        {saving() ? "Saving…" : "Save"}
      </UiButton>
    </>
  );

  const content = () => (
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="mx-auto max-w-5xl space-y-4 p-3.5 lg:p-4">
        <Show
          when={group() !== "device"}
          fallback={
            <div data-settings-panel="device" class="space-y-4">
              <PushSettings />
              <TokenSettings />
              <DaemonInfo />
            </div>
          }
        >
          <Show
            when={state.cfg && activeGroup()}
            fallback={
              <div class="p-3 text-xs text-muted-foreground">
                <Show when={loadError()} fallback={loading() ? "Loading the daemon's configuration…" : null}>
                  {(err) => (
                    <div class="space-y-2">
                      <div class="text-red-300">Could not load the configuration: {err()}</div>
                      <UiButton variant="secondary" size="sm" onClick={() => void load()}>
                        Retry
                      </UiButton>
                    </div>
                  )}
                </Show>
              </div>
            }
          >
            <div data-settings-panel={group()} class="space-y-4">
              <For each={activeGroup()!.sections}>
                {(section) => (
                  <section data-settings-section={section.id} class="space-y-3 rounded-xl border border-border bg-card p-4">
                    <h3 class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{section.title}</h3>
                    <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                      <For each={section.fields}>
                        {(field) => (
                          <ConfigFieldInput
                            field={field}
                            value={state.cfg ? getConfigValue(state.cfg, field.path) : undefined}
                            error={fieldError()?.path === field.path ? fieldError()!.text : null}
                            onChange={(v) => change(field.path, v)}
                            valueOf={(path) => (state.cfg ? getConfigValue(state.cfg, path) : undefined)}
                            onChangePath={change}
                          />
                        )}
                      </For>
                    </div>
                  </section>
                )}
              </For>
              <Show when={group() === "agents"}>
                <AgentsMuxStatus />
              </Show>
            </div>
          </Show>
        </Show>
      </div>
    </div>
  );

  return (
    <div data-settings-view="" data-layout={bp.isWide() ? "wide" : "narrow"} class="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      <header class="safe-top flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/40 px-4 py-2">
        <div class="flex items-center gap-2">
          <h2 class="text-sm font-semibold">Settings</h2>
          <Show when={dirty()}>
            <Badge variant="warning">unsaved</Badge>
          </Show>
          <Show when={configError()}>
            <Badge variant="destructive">config error</Badge>
          </Show>
        </div>
        <Show when={bp.isWide() && group() !== "device"}>
          <div class="flex items-center gap-2">{saveButtons()}</div>
        </Show>
      </header>

      <Show when={configError()}>
        {(err) => (
          <div class="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-1.5 text-xs text-red-300">The daemon's config file has an error: {err()}</div>
        )}
      </Show>
      <Show when={notice()}>
        {(n) => (
          <div
            data-settings-notice={n().kind}
            role={n().kind === "error" ? "alert" : "status"}
            class={[
              "flex shrink-0 items-center justify-between gap-2 border-b px-4 py-1.5 text-xs",
              n().kind === "success" ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300" : "border-red-500/30 bg-red-500/10 text-red-300",
            ].join(" ")}
          >
            <span>{n().text}</span>
            <button type="button" onClick={() => setNotice(null)} class="cursor-pointer underline">
              dismiss
            </button>
          </div>
        )}
      </Show>

      <Show
        when={bp.isWide()}
        fallback={
          <div class="flex min-h-0 flex-1 flex-col">
            <nav data-settings-nav="chips" class="no-scrollbar flex shrink-0 gap-1.5 overflow-x-auto border-b border-border px-3 py-2">
              <For each={groups()}>{(g) => groupButton(g, false)}</For>
            </nav>
            {content()}
            <Show when={group() !== "device" && state.cfg}>
              <div class="safe-bottom flex shrink-0 justify-end gap-2 border-t border-border bg-card px-3 py-2">{saveButtons()}</div>
            </Show>
          </div>
        }
      >
        <div class="flex min-h-0 flex-1">
          <nav data-settings-nav="sidebar" class="flex w-44 shrink-0 flex-col gap-0.5 border-r border-border p-2">
            <For each={groups()}>{(g) => groupButton(g, true)}</For>
          </nav>
          {content()}
        </div>
      </Show>
    </div>
  );
}

