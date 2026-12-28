import { For, Match, Show, Switch, createEffect, createMemo, createSignal, createStore, onCleanup, snapshot, untrack } from "solid-js";
import { AgentIcon } from "../../components/AgentIcon";
import { HostPicker } from "../../components/HostSection";
import { LeashLoader } from "../../components/LeashLoader";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { LeashConfig, SessionPreset } from "../../daemon/generated/protocol";
import { isLocalHost, normalizeHostId } from "../../daemon/hosts";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { RemotesPanel } from "../remotes/RemotesManager";
import { AgentSettingsBlock, MuxPowerupsSection, useAgentDiagnostics } from "./AgentsMuxStatus";
import { ConfigFieldInput } from "./ConfigField";
import { DaemonInfo, PushSettings, TokenSettings } from "./DeviceSettings";
import {
  CONFIG_GROUPS,
  SETTINGS_TABS,
  fieldForError,
  getConfigValue,
  groupOfField,
  setConfigValue,
  validateConfig,
  type ConfigSection,
  type SettingsTabDef,
  type SettingsTabId,
} from "./fields";
import { RawJsonEditor } from "./RawJsonEditor";
import { SessionPresetsEditor } from "./SessionPresetsEditor";
import { ShortcutsSettings } from "./ShortcutsSettings";
import { ThemeSettingsSection } from "./ThemeSettings";

type SaveState = "idle" | "saving" | "saved" | "error";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function AgentsTabContent(props: {
  sections: ConfigSection[];
  cfg: LeashConfig;
  hostId: string;
  fieldErrors: Record<string, string>;
  resetTick: number;
  onChange: (path: string, value: unknown) => void;
  onCommit: () => void;
  onFieldError: (path: string, err: string | null) => void;
}) {
  const daemon = useDaemon();
  const { diagnostics, loading, refresh, byAgent } = useAgentDiagnostics(() => props.hostId);
  const readyCount = () => diagnostics().filter((d) => d.cli_found).length;

  return (
    <div data-settings-panel="agents" class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border/80 pb-3">
        <p class="text-xs text-muted-foreground">
          <Show
            when={diagnostics().length > 0}
            fallback={
              loading() ? (
                <span class="inline-flex items-center gap-2">
                  <LeashLoader class="h-5 w-5" />
                  Probing agent CLIs and ACP adapters…
                </span>
              ) : (
                "CLI commands, ACP adapters and session defaults."
              )
            }
          >
            {readyCount()} of {diagnostics().length} agents installed on {daemon.hostName(props.hostId)}. Uninstalled agents are collapsed below.
          </Show>
        </p>
        <UiButton variant="outline" size="sm" disabled={loading()} onClick={() => void refresh()}>
          <Show
            when={loading()}
            fallback={
              <>
                <PhosphorIcon name="arrows-clockwise" class="h-3.5 w-3.5" />
                Refresh status
              </>
            }
          >
            <LeashLoader class="h-4 w-4" />
            Checking…
          </Show>
        </UiButton>
      </div>

      <div class="divide-y divide-border/80">
        <For each={props.sections}>
          {(section) => (
            <AgentSettingsBlock
              sectionId={section.id}
              agent={section.agent!}
              title={section.title}
              diag={byAgent(section.agent!)}
              hostId={props.hostId}
              loading={loading()}
              onInstalled={async () => {
                await refresh();
                void daemon.refreshStatus(props.hostId);
              }}
            >
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <For each={section.fields}>
                  {(field) => (
                    <ConfigFieldInput
                      field={field}
                      hostId={props.hostId}
                      value={getConfigValue(props.cfg, field.path)}
                      error={props.fieldErrors[field.path] ?? null}
                      resetTick={props.resetTick}
                      onChange={(v) => props.onChange(field.path, v)}
                      onCommit={props.onCommit}
                      onFieldError={(err) => props.onFieldError(field.path, err)}
                      valueOf={(path) => getConfigValue(props.cfg, path)}
                      onChangePath={props.onChange}
                    />
                  )}
                </For>
              </div>
            </AgentSettingsBlock>
          )}
        </For>
      </div>
    </div>
  );
}

/**
 * Full configuration editor for Leash. Renders as a two-pane modal body (left tab rail +
 * broad scrollable right pane) on wide screens and a full-screen page with a chip strip on
 * narrow ones. Edits autosave on field blur (or immediately on discrete controls); invalid
 * values are blocked from saving and highlighted inline.
 */
export function SettingsView(props: {
  mode?: "page" | "modal";
  initialGroup?: SettingsTabId | null;
  initialHostId?: string | null;
  onClose?: () => void;
}) {
  const daemon = useDaemon();
  const bp = useBreakpoint();
  const [state, setState] = createStore<{ cfg: LeashConfig | null }>({ cfg: null });
  const [group, setGroup] = createSignal<SettingsTabId>(untrack(() => props.initialGroup ?? "general"));
  const [hostId, setHostId] = createSignal<string>(normalizeHostId(untrack(() => props.initialHostId) ?? undefined));
  const [loading, setLoading] = createSignal(true);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [saveState, setSaveState] = createSignal<SaveState>("idle");
  const [reloading, setReloading] = createSignal(false);
  const [notice, setNotice] = createSignal<{ kind: "success" | "error"; text: string } | null>(null);
  const [fieldErrors, setFieldErrors] = createSignal<Record<string, string>>({});
  const [jsonInvalid, setJsonInvalid] = createSignal(false);
  const [resetTick, setResetTick] = createSignal(0);

  let saveScheduled = false;
  let saveInFlight = false;
  let saveQueued = false;
  let savedTimer: ReturnType<typeof setTimeout> | undefined;

  onCleanup(() => {
    if (savedTimer) clearTimeout(savedTimer);
  });

  createEffect(
    () => props.initialGroup,
    (next) => {
      if (next) setGroup(next);
    },
  );

  createEffect(
    () => props.initialHostId,
    (next) => {
      if (next) setHostId(normalizeHostId(next));
    },
  );

  const isModal = () => props.mode === "modal";
  const activeTab = createMemo(() => SETTINGS_TABS.find((t) => t.id === group()) ?? SETTINGS_TABS[0]!);
  const activeGroup = createMemo(() => CONFIG_GROUPS.find((g) => g.id === group()) ?? null);
  const configError = () => daemon.stateFor(hostId()).status?.config_error ?? null;
  const hasValidationErrors = createMemo(() => Object.keys(fieldErrors()).length > 0 || jsonInvalid());
  const showHostSelector = createMemo(
    () => daemon.hasRemotes() && group() !== "remotes" && group() !== "shortcuts",
  );

  function tabHasError(id: SettingsTabId): boolean {
    if (id === "json") return jsonInvalid();
    for (const path of Object.keys(fieldErrors())) {
      if (groupOfField(path) === id) return true;
    }
    return false;
  }

  function clearSavedTimer() {
    if (savedTimer) {
      clearTimeout(savedTimer);
      savedTimer = undefined;
    }
  }

  function markSaved() {
    clearSavedTimer();
    setSaveState("saved");
    savedTimer = setTimeout(() => {
      if (saveState() === "saved") setSaveState("idle");
    }, 2400);
  }

  async function load(silent = false, targetHostId = hostId()) {
    if (!silent) {
      setLoading(true);
      setLoadError(null);
      setState((s) => {
        s.cfg = null;
      });
    }
    try {
      const cfg = await daemon.apiFor(targetHostId).getConfig();
      if (hostId() !== targetHostId) return;
      setState((s) => {
        s.cfg = cfg;
      });
      if (!silent) {
        setFieldErrors({});
        setJsonInvalid(false);
        setResetTick((t) => t + 1);
      }
    } catch (err) {
      if (!silent && hostId() === targetHostId) setLoadError(message(err));
    } finally {
      if (!silent && hostId() === targetHostId) setLoading(false);
    }
  }

  createEffect(hostId, (hid) => {
    clearSavedTimer();
    setNotice(null);
    setSaveState("idle");
    setFieldErrors({});
    setJsonInvalid(false);
    void load(false, hid);
  });

  function setFieldError(path: string, err: string | null) {
    setFieldErrors((prev) => {
      if (!err) {
        if (!(path in prev)) return prev;
        const next = { ...prev };
        delete next[path];
        return next;
      }
      if (prev[path] === err) return prev;
      return { ...prev, [path]: err };
    });
    if (err) {
      clearSavedTimer();
      setSaveState("error");
    } else if (Object.keys(fieldErrors()).length === 0 && !jsonInvalid() && saveState() === "error") {
      setSaveState("idle");
    }
  }

  function change(path: string, value: unknown) {
    setState((s) => {
      if (s.cfg) setConfigValue(s.cfg, path, value);
    });
    if (notice()?.kind === "error") setNotice(null);
  }

  async function persistConfig(candidate: LeashConfig, options: { mergeRemotes: boolean }): Promise<boolean> {
    const invalid = validateConfig(candidate);
    if (invalid) {
      setFieldError(invalid.path, invalid.message);
      setSaveState("error");
      return false;
    }
    const hid = hostId();
    saveInFlight = true;
    clearSavedTimer();
    setSaveState("saving");
    setNotice(null);
    try {
      let body = candidate;
      if (options.mergeRemotes) {
        // Remote hosts may have changed in the Hosts manager; keep the daemon's copy.
        const latest = await daemon.apiFor(hid).getConfig().catch(() => null);
        if (latest) {
          body = { ...candidate, remotes: latest.remotes };
        }
      }
      await daemon.apiFor(hid).putConfig(body);
      if (hostId() === hid) {
        if (!options.mergeRemotes) {
          setState((s) => {
            s.cfg = body;
          });
          setFieldErrors({});
          setResetTick((t) => t + 1);
        } else {
          setState((s) => {
            if (s.cfg) s.cfg.remotes = body.remotes;
          });
        }
        markSaved();
      }
      void Promise.all([daemon.refreshStatus(hid), daemon.refreshRepos(hid), daemon.refreshRoutines(hid)]);
      return true;
    } catch (err) {
      if (hostId() === hid) {
        const text = message(err);
        const field = fieldForError(text);
        if (field) {
          setFieldError(field.path, text);
          const owner = groupOfField(field.path);
          if (owner) setGroup(owner);
        }
        setNotice({ kind: "error", text });
        setSaveState("error");
      }
      return false;
    } finally {
      saveInFlight = false;
      if (saveQueued) {
        saveQueued = false;
        void flushFormSave();
      }
    }
  }

  async function flushFormSave() {
    if (Object.keys(fieldErrors()).length > 0) {
      setSaveState("error");
      return;
    }
    const plain = snapshot(state).cfg;
    if (!plain) return;
    if (saveInFlight) {
      saveQueued = true;
      return;
    }
    await persistConfig(plain, { mergeRemotes: true });
  }

  /** Coalesces paired field mutations in the same tick (e.g. model + effort reset) into one PUT. */
  function scheduleSave() {
    if (saveScheduled) return;
    saveScheduled = true;
    queueMicrotask(() => {
      saveScheduled = false;
      void flushFormSave();
    });
  }

  function changePresets(next: SessionPreset[]) {
    setState((s) => {
      if (s.cfg) s.cfg.sessionPresets = next;
    });
    setFieldError("sessionPresets", null);
    scheduleSave();
  }

  async function reload() {
    const hid = hostId();
    setReloading(true);
    setNotice(null);
    setFieldErrors({});
    setJsonInvalid(false);
    try {
      const res = await daemon.apiFor(hid).reloadConfig();
      if (!res.ok) {
        setNotice({ kind: "error", text: res.error ?? "Reload failed" });
        setSaveState("error");
        return;
      }
      await load(false, hid);
      void daemon.refreshStatus(hid);
      setSaveState("idle");
      setNotice({ kind: "success", text: "Reloaded the configuration from disk." });
    } catch (err) {
      setNotice({ kind: "error", text: message(err) });
      setSaveState("error");
    } finally {
      setReloading(false);
    }
  }

  function selectTab(id: SettingsTabId) {
    setGroup(id);
    // Switching into the raw JSON tab refreshes remotes edited through /api/remotes.
    if (id === "json" && !hasValidationErrors() && !saveInFlight) {
      void load(true);
    }
  }

  const statusIndicator = () => {
    const s = saveState();
    if (s === "saving") {
      return (
        <span data-settings-status="saving" class="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <LeashLoader class="h-4 w-4" />
          Saving…
        </span>
      );
    }
    if (s === "saved" && !hasValidationErrors()) {
      return (
        <span data-settings-status="saved" class="inline-flex items-center gap-1 text-xs text-status-running">
          <PhosphorIcon name="check" class="h-3.5 w-3.5" />
          Saved
        </span>
      );
    }
    if (hasValidationErrors() || s === "error") {
      return (
        <span data-settings-status="error">
          <Badge variant="destructive">{hasValidationErrors() ? "Invalid value" : "Save failed"}</Badge>
        </span>
      );
    }
    return null;
  };

  const tabButton = (t: SettingsTabDef, vertical: boolean) => {
    const active = () => group() === t.id;
    const err = () => tabHasError(t.id);
    return (
      <button
        type="button"
        data-settings-group={t.id}
        aria-current={active() ? "page" : undefined}
        onClick={() => selectTab(t.id)}
        class={[
          "shrink-0 cursor-pointer touch-manipulation font-medium transition-colors",
          vertical
            ? "flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-xs"
            : "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs",
          active()
            ? vertical
              ? "bg-accent text-foreground"
              : "border-primary bg-accent text-foreground"
            : vertical
              ? "text-muted-foreground hover:bg-muted/80 hover:text-foreground"
              : "border-border bg-background text-muted-foreground",
        ].join(" ")}
      >
        <PhosphorIcon name={t.icon} class="h-4 w-4 shrink-0 opacity-80" />
        <span class="min-w-0 flex-1 truncate">{t.label}</span>
        <Show when={err()}>
          <span
            data-tab-error={t.id}
            aria-label="Has invalid field"
            class="h-1.5 w-1.5 shrink-0 rounded-full bg-status-error"
          />
        </Show>
      </button>
    );
  };

  const configFallback = () => (
    <div class="p-3 text-xs text-muted-foreground">
      <Show
        when={loadError()}
        fallback={
          loading() ? (
            <div role="status" class="flex items-center gap-2">
              <LeashLoader class="h-8 w-8" />
              <span>Loading the daemon's configuration…</span>
            </div>
          ) : null
        }
      >
        {(err) => (
          <div class="space-y-2">
            <div class="text-status-error">Could not load the configuration: {err()}</div>
            <UiButton variant="secondary" size="sm" onClick={() => void load()}>
              Retry
            </UiButton>
          </div>
        )}
      </Show>
    </div>
  );

  const panelBody = () => (
    <div
      class={
        group() === "json"
          ? "flex min-h-0 flex-1 flex-col overflow-hidden"
          : "scroll-touch min-h-0 flex-1 overflow-y-auto"
      }
    >
      <div
        class={[
          "mx-auto w-full",
          group() === "json" ? "flex min-h-0 flex-1 flex-col" : "",
          isModal() ? "max-w-4xl px-6 py-5" : "max-w-5xl p-4 lg:p-6",
        ].join(" ")}
      >
        <Switch>
          <Match when={group() === "device"}>
            <div data-settings-panel="device" class="divide-y divide-border/80">
              <Show when={isLocalHost(hostId())}>
                <PushSettings />
                <TokenSettings />
              </Show>
              <DaemonInfo hostId={hostId()} />
            </div>
          </Match>

          <Match when={group() === "remotes"}>
            <div data-settings-panel="remotes">
              <RemotesPanel />
            </div>
          </Match>

          <Match when={group() === "shortcuts"}>
            <ShortcutsSettings />
          </Match>

          <Match when={group() === "json"}>
            <Show when={state.cfg} fallback={configFallback()}>
              {(cfg) => (
                <div data-settings-panel="json" class="flex min-h-0 flex-1 flex-col">
                  <RawJsonEditor
                    cfg={cfg()}
                    saving={saveState() === "saving"}
                    resetTick={resetTick()}
                    externalError={notice()?.kind === "error" ? notice()!.text : null}
                    onValidStateChange={(inv) => {
                      setJsonInvalid(inv);
                      if (inv) {
                        clearSavedTimer();
                        setSaveState("error");
                      } else if (Object.keys(fieldErrors()).length === 0 && saveState() === "error") {
                        setSaveState("idle");
                      }
                    }}
                    onSaveConfig={(next) => persistConfig(next, { mergeRemotes: false })}
                  />
                </div>
              )}
            </Show>
          </Match>

          <Match when={group() === "agents" && activeGroup()}>
            {(grp) => (
              <Show when={state.cfg} fallback={configFallback()}>
                {(cfg) => (
                  <AgentsTabContent
                    sections={grp().sections}
                    cfg={cfg()}
                    hostId={hostId()}
                    fieldErrors={fieldErrors()}
                    resetTick={resetTick()}
                    onChange={change}
                    onCommit={scheduleSave}
                    onFieldError={setFieldError}
                  />
                )}
              </Show>
            )}
          </Match>

          <Match when={activeGroup()}>
            {(grp) => (
              <div data-settings-panel={grp().id} class="divide-y divide-border/80">
                <Show when={grp().id === "general"}>
                  <ThemeSettingsSection />
                </Show>
                <Show when={state.cfg} fallback={configFallback()}>
                  {(cfg) => (
                    <>
                      <For each={grp().sections}>
                        {(section) => (
                          <section data-settings-section={section.id} class="space-y-4 py-6 first:pt-0 last:pb-0">
                            <div>
                              <div class="flex items-center gap-2">
                                <Show when={section.agent}>
                                  {(agent) => <AgentIcon agent={agent()} class="h-4 w-4" />}
                                </Show>
                                <h3 class="text-sm font-semibold tracking-tight text-foreground">
                                  {section.title}
                                </h3>
                              </div>
                              <Show when={section.description}>
                                {(desc) => <p class="mt-0.5 text-xs text-muted-foreground">{desc()}</p>}
                              </Show>
                            </div>
                            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                              <For each={section.fields}>
                                {(field) => (
                                  <ConfigFieldInput
                                    field={field}
                                    hostId={hostId()}
                                    value={getConfigValue(cfg(), field.path)}
                                    error={fieldErrors()[field.path] ?? null}
                                    resetTick={resetTick()}
                                    onChange={(v) => change(field.path, v)}
                                    onCommit={scheduleSave}
                                    onFieldError={(err) => setFieldError(field.path, err)}
                                    valueOf={(path) => getConfigValue(cfg(), path)}
                                    onChangePath={change}
                                  />
                                )}
                              </For>
                            </div>
                          </section>
                        )}
                      </For>

                      <Show when={grp().id === "sessions"}>
                        <SessionPresetsEditor
                          presets={cfg().sessionPresets ?? []}
                          defaultAgent={cfg().defaultAgent}
                          hostId={hostId()}
                          disabled={saveState() === "saving"}
                          error={fieldErrors().sessionPresets ?? null}
                          onChange={changePresets}
                        />
                      </Show>

                      <Show when={grp().id === "runtime"}>
                        <MuxPowerupsSection hostId={hostId()} />
                      </Show>
                    </>
                  )}
                </Show>
              </div>
            )}
          </Match>
        </Switch>
      </div>
    </div>
  );

  const hostSelectorBar = () => (
    <Show when={showHostSelector()}>
      <div
        data-settings-host-bar=""
        class="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-card/30 px-4 py-2 lg:px-6"
      >
        <span class="text-[11px] font-medium text-muted-foreground">Host</span>
        <HostPicker value={hostId()} onChange={setHostId} label="" />
      </div>
    </Show>
  );

  const banners = () => (
    <>
      {hostSelectorBar()}
      <Show when={configError()}>
        {(err) => (
          <div class="shrink-0 border-b border-status-error/35 bg-status-error/10 px-4 py-1.5 text-xs text-status-error">
            The daemon's config file has an error: {err()}
          </div>
        )}
      </Show>
      <Show when={notice()}>
        {(n) => (
          <div
            data-settings-notice={n().kind}
            role={n().kind === "error" ? "alert" : "status"}
            class={[
              "flex shrink-0 items-center justify-between gap-2 border-b px-4 py-1.5 text-xs",
              n().kind === "success"
                ? "border-status-running/35 bg-status-running/10 text-status-running"
                : "border-status-error/35 bg-status-error/10 text-status-error",
            ].join(" ")}
          >
            <span>{n().text}</span>
            <button type="button" onClick={() => setNotice(null)} class="cursor-pointer underline">
              dismiss
            </button>
          </div>
        )}
      </Show>
    </>
  );

  const reloadButton = () => (
    <UiButton
      variant="outline"
      size="sm"
      disabled={reloading() || saveState() === "saving"}
      onClick={() => void reload()}
    >
      <Show
        when={reloading()}
        fallback={
          <>
            <PhosphorIcon name="arrows-clockwise" class="h-3.5 w-3.5" />
            Reload
          </>
        }
      >
        <LeashLoader class="h-4 w-4" />
        Reloading…
      </Show>
    </UiButton>
  );

  return (
    <div
      data-settings-view=""
      data-settings-mode={isModal() ? "modal" : "page"}
      data-layout={bp.isWide() ? "wide" : "narrow"}
      class="flex h-full min-h-0 flex-col overflow-hidden bg-background"
    >
      <Show
        when={bp.isWide()}
        fallback={
          <>
            <header class="safe-top flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/40 px-4 py-2">
              <div class="flex items-center gap-2">
                <h2 class="text-sm font-semibold">Settings</h2>
                <Show when={configError()}>
                  <Badge variant="destructive">config error</Badge>
                </Show>
                {statusIndicator()}
              </div>
              <div class="flex items-center gap-2">{reloadButton()}</div>
            </header>
            {banners()}
            <nav data-settings-nav="chips" class="no-scrollbar flex shrink-0 gap-1.5 overflow-x-auto border-b border-border px-3 py-2">
              <For each={SETTINGS_TABS}>{(t) => tabButton(t, false)}</For>
            </nav>
            {panelBody()}
          </>
        }
      >
        <div class="flex min-h-0 flex-1">
          <aside class="flex w-56 shrink-0 flex-col border-r border-border bg-card/70">
            <div class="flex h-13 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
              <div class="flex items-center gap-2">
                <PhosphorIcon name="gear-six" class="h-4 w-4 text-muted-foreground" />
                <h2 class="text-sm font-semibold text-foreground">Settings</h2>
              </div>
              <Show when={configError()}>
                <Badge variant="destructive">error</Badge>
              </Show>
            </div>
            <nav data-settings-nav="sidebar" class="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2.5">
              <For each={SETTINGS_TABS}>{(t) => tabButton(t, true)}</For>
            </nav>
          </aside>

          <div class="flex min-w-0 flex-1 flex-col">
            <header class="flex h-13 shrink-0 items-center justify-between gap-3 border-b border-border bg-card/30 px-6">
              <div class="min-w-0">
                <h3 class="truncate text-sm font-semibold text-foreground">{activeTab().label}</h3>
                <p class="truncate text-[11px] text-muted-foreground">{activeTab().description}</p>
              </div>
              <div class="flex shrink-0 items-center gap-2.5">
                {statusIndicator()}
                {reloadButton()}
                <Show when={props.onClose}>
                  {(close) => (
                    <button
                      type="button"
                      data-settings-close=""
                      onClick={() => close()()}
                      aria-label="Close settings"
                      class="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <PhosphorIcon name="x" class="h-4 w-4" />
                    </button>
                  )}
                </Show>
              </div>
            </header>
            {banners()}
            {panelBody()}
          </div>
        </div>
      </Show>
    </div>
  );
}
