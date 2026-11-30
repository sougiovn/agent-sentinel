import { For, Show, createSignal, createStore, onSettled, snapshot } from "solid-js";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/solid";
import { api } from "../lib/api";
import { joinListInput, splitListInput } from "@sentinel/ui-kit/lib";
import type { AgentKind, SentinelConfig } from "@sentinel/ui-kit/daemon";
import { Badge, INPUT_CLS, TEXTAREA_CLS, UiButton } from "../components/ui/primitives";

const AGENT_KEYS: AgentKind[] = ["agy", "opencode", "codex", "claude"];

export function SettingsView(props: {
  configError: string | null;
  onConfigSaved: () => Promise<void>;
}) {
  const [state, setState] = createStore<{ cfg: SentinelConfig | null }>({ cfg: null });
  const [activeTab, setActiveTab] = createSignal<string>("general");
  const [loading, setLoading] = createSignal(true);
  const [saving, setSaving] = createSignal(false);
  const [reloading, setReloading] = createSignal(false);
  const [dirty, setDirty] = createSignal(false);
  const [notice, setNotice] = createSignal<{ kind: "success" | "error"; text: string } | null>(
    null,
  );

  async function loadConfig() {
    setLoading(true);
    try {
      const cfg = await api.getConfig();
      setState((s) => {
        s.cfg = cfg;
      });
      setDirty(false);
    } catch (err) {
      setNotice({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setLoading(false);
    }
  }

  onSettled(() => {
    void loadConfig();
  });

  function mutateCfg(fn: (cfg: SentinelConfig) => void) {
    setState((s) => {
      if (s.cfg) fn(s.cfg);
    });
    setDirty(true);
    setNotice(null);
  }

  async function handleSave() {
    const plain = snapshot(state).cfg;
    if (!plain) return;
    setSaving(true);
    setNotice(null);
    try {
      await api.putConfig(plain);
      setDirty(false);
      setNotice({ kind: "success", text: "Configuration saved and applied." });
      await props.onConfigSaved();
    } catch (err) {
      setNotice({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSaving(false);
    }
  }

  async function handleReload() {
    setReloading(true);
    setNotice(null);
    try {
      const res = await api.reloadConfig();
      if (!res.ok) {
        setNotice({ kind: "error", text: res.error ?? "Reload failed" });
      } else {
        await loadConfig();
        await props.onConfigSaved();
        setNotice({ kind: "success", text: "Reloaded configuration from disk." });
      }
    } catch (err) {
      setNotice({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setReloading(false);
    }
  }

  return (
    <div class="flex h-full min-h-0 flex-col overflow-hidden">
      {/* Header */}
      <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/40 px-4 py-2">
        <div class="flex items-center gap-2">
          <h2 class="text-sm font-semibold">Settings</h2>
          <Show when={dirty()}>
            <Badge variant="warning">unsaved changes</Badge>
          </Show>
          <Show when={props.configError}>
            <Badge variant="destructive">config error</Badge>
          </Show>
        </div>
        <div class="flex items-center gap-2">
          <UiButton variant="outline" size="sm" disabled={reloading()} onClick={handleReload}>
            {reloading() ? "Reloading…" : "Reload"}
          </UiButton>
          <UiButton
            variant="default"
            size="sm"
            disabled={saving() || !state.cfg}
            onClick={handleSave}
          >
            {saving() ? "Saving…" : "Save Config"}
          </UiButton>
        </div>
      </div>

      {/* Notices */}
      <Show when={props.configError}>
        {(err) => (
          <div class="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-1.5 text-xs text-red-300">
            Daemon config error: {err()}
          </div>
        )}
      </Show>
      <Show when={notice()}>
        {(n) => (
          <div
            class={[
              "flex shrink-0 items-center justify-between border-b px-4 py-1.5 text-xs",
              n().kind === "success"
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                : "border-red-500/30 bg-red-500/10 text-red-300",
            ]}
          >
            <span>{n().text}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              class="underline cursor-pointer"
            >
              dismiss
            </button>
          </div>
        )}
      </Show>

      {/* Content */}
      <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
        <Show
          when={!loading() && state.cfg}
          fallback={
            <div class="p-6 text-xs text-muted-foreground">Loading daemon configuration…</div>
          }
        >
          {(cfg) => (
            <Tabs
              value={activeTab()}
              onValueChange={(v) => {
                if (v) setActiveTab(v);
              }}
              class="flex min-h-0 flex-1 flex-col overflow-hidden"
            >
              <TabsList class="flex shrink-0 items-center gap-1 border-b border-border bg-card/30 px-4 py-1.5">
                <TabsTab
                  value="general"
                  class="rounded-md px-3 py-1 text-xs font-medium text-muted-foreground transition-colors data-[selected]:bg-accent data-[selected]:text-foreground cursor-pointer"
                >
                  General
                </TabsTab>
                <TabsTab
                  value="prs"
                  class="rounded-md px-3 py-1 text-xs font-medium text-muted-foreground transition-colors data-[selected]:bg-accent data-[selected]:text-foreground cursor-pointer"
                >
                  Pull Requests
                </TabsTab>
                <TabsTab
                  value="jira"
                  class="rounded-md px-3 py-1 text-xs font-medium text-muted-foreground transition-colors data-[selected]:bg-accent data-[selected]:text-foreground cursor-pointer"
                >
                  Jira
                </TabsTab>
                <TabsTab
                  value="routines"
                  class="rounded-md px-3 py-1 text-xs font-medium text-muted-foreground transition-colors data-[selected]:bg-accent data-[selected]:text-foreground cursor-pointer"
                >
                  Routines
                </TabsTab>
              </TabsList>

              {/* GENERAL TAB */}
              <TabsPanel
                value="general"
                class="min-h-0 flex-1 overflow-y-auto p-4 space-y-5 data-[hidden]:hidden"
              >
                <section class="rounded-lg border border-border bg-card p-4 space-y-3 text-xs">
                  <h3 class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Runtime & Polling
                  </h3>
                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div>
                      <label class="mb-1 block text-muted-foreground">Runtime Mode</label>
                      <select
                        value={cfg().runtime}
                        onChange={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.runtime = val;
                          });
                        }}
                        class={INPUT_CLS}
                      >
                        <option value="embedded">embedded (ACP + libghostty-vt)</option>
                        <option value="mux">external multiplexer</option>
                      </select>
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">Multiplexer (legacy)</label>
                      <select
                        value={cfg().multiplexer}
                        onChange={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.multiplexer = val;
                          });
                        }}
                        class={INPUT_CLS}
                      >
                        <option value="rex">rex</option>
                        <option value="herdr">herdr</option>
                        <option value="hc">hc</option>
                      </select>
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">
                        PR Poll Interval (sec, ≥ 30)
                      </label>
                      <input
                        type="number"
                        min={30}
                        value={cfg().pollIntervalSec}
                        onInput={(e) => {
                          const n = Number(e.currentTarget.value) || 30;
                          mutateCfg((c) => {
                            c.pollIntervalSec = n;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                  </div>
                </section>

                <section class="rounded-lg border border-border bg-card p-4 space-y-3 text-xs">
                  <h3 class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Evaluator
                  </h3>
                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div>
                      <label class="mb-1 block text-muted-foreground">Evaluator Model</label>
                      <input
                        type="text"
                        value={cfg().evaluator.model}
                        onInput={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.evaluator.model = val;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">
                        Max Budget USD (0 = unlimited)
                      </label>
                      <input
                        type="number"
                        step="0.05"
                        min={0}
                        value={cfg().evaluator.maxBudgetUsd}
                        onInput={(e) => {
                          const n = Number(e.currentTarget.value) || 0;
                          mutateCfg((c) => {
                            c.evaluator.maxBudgetUsd = n;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">Failed CI Log Lines</label>
                      <input
                        type="number"
                        min={10}
                        value={cfg().evaluator.failedLogLines}
                        onInput={(e) => {
                          const n = Number(e.currentTarget.value) || 150;
                          mutateCfg((c) => {
                            c.evaluator.failedLogLines = n;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                  </div>
                </section>

                <section class="rounded-lg border border-border bg-card p-4 space-y-3 text-xs">
                  <h3 class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Agents
                  </h3>
                  <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
                    <For each={AGENT_KEYS}>
                      {(key) => (
                        <div class="rounded-md border border-border/70 bg-background/50 p-3 space-y-2">
                          <div class="font-mono font-semibold text-foreground">{key}</div>
                          <div>
                            <label class="mb-1 block text-[11px] text-muted-foreground">
                              Command
                            </label>
                            <input
                              type="text"
                              value={cfg().agents[key].command}
                              onInput={(e) => {
                                const val = e.currentTarget.value;
                                mutateCfg((c) => {
                                  c.agents[key].command = val;
                                });
                              }}
                              class={`${INPUT_CLS} font-mono`}
                            />
                          </div>
                          <div>
                            <label class="mb-1 block text-[11px] text-muted-foreground">
                              Extra Args (comma-separated)
                            </label>
                            <input
                              type="text"
                              value={joinListInput(cfg().agents[key].args)}
                              onInput={(e) => {
                                const list = splitListInput(e.currentTarget.value);
                                mutateCfg((c) => {
                                  c.agents[key].args = list;
                                });
                              }}
                              class={`${INPUT_CLS} font-mono`}
                            />
                          </div>
                          <div>
                            <label class="mb-1 block text-[11px] text-muted-foreground">
                              ACP Adapter Override (comma-separated, optional)
                            </label>
                            <input
                              type="text"
                              value={joinListInput(cfg().agents[key].acpCommand ?? [])}
                              onInput={(e) => {
                                const list = splitListInput(e.currentTarget.value);
                                mutateCfg((c) => {
                                  c.agents[key].acpCommand = list.length > 0 ? list : null;
                                });
                              }}
                              placeholder="e.g. claude-agent-acp"
                              class={`${INPUT_CLS} font-mono`}
                            />
                          </div>
                        </div>
                      )}
                    </For>
                  </div>
                </section>

                <section class="rounded-lg border border-border bg-card p-4 space-y-3 text-xs">
                  <h3 class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Spawn & Concurrency
                  </h3>
                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div>
                      <label class="mb-1 block text-muted-foreground">Max Concurrent (0 = ∞)</label>
                      <input
                        type="number"
                        min={0}
                        value={cfg().spawn.maxConcurrent}
                        onInput={(e) => {
                          const n = Number(e.currentTarget.value) || 0;
                          mutateCfg((c) => {
                            c.spawn.maxConcurrent = n;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">Busy Timeout (min)</label>
                      <input
                        type="number"
                        min={1}
                        value={cfg().spawn.busyTimeoutMin}
                        onInput={(e) => {
                          const n = Number(e.currentTarget.value) || 60;
                          mutateCfg((c) => {
                            c.spawn.busyTimeoutMin = n;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">Start Timeout (sec)</label>
                      <input
                        type="number"
                        min={10}
                        value={cfg().spawn.startTimeoutSec}
                        onInput={(e) => {
                          const n = Number(e.currentTarget.value) || 300;
                          mutateCfg((c) => {
                            c.spawn.startTimeoutSec = n;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                  </div>
                </section>

                <section class="rounded-lg border border-border bg-card p-4 space-y-3 text-xs">
                  <h3 class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Notifications
                  </h3>
                  <div class="flex flex-wrap items-center gap-4">
                    <label class="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={cfg().notifications.enabled}
                        onChange={(e) => {
                          const checked = e.currentTarget.checked;
                          mutateCfg((c) => {
                            c.notifications.enabled = checked;
                          });
                        }}
                      />
                      Enable notifications
                    </label>
                    <div class="flex items-center gap-2">
                      <span class="text-muted-foreground">Method:</span>
                      <input
                        type="text"
                        value={cfg().notifications.method}
                        onInput={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.notifications.method = val;
                          });
                        }}
                        class={`${INPUT_CLS} w-36 font-mono`}
                      />
                    </div>
                  </div>
                  <div class="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 pt-1">
                    <For each={Object.keys(cfg().notifications.events).sort()}>
                      {(evKey) => (
                        <label class="flex items-center gap-1.5 cursor-pointer font-mono text-[11px]">
                          <input
                            type="checkbox"
                            checked={Boolean(cfg().notifications.events[evKey])}
                            onChange={(e) => {
                              const checked = e.currentTarget.checked;
                              mutateCfg((c) => {
                                c.notifications.events[evKey] = checked;
                              });
                            }}
                          />
                          {evKey}
                        </label>
                      )}
                    </For>
                  </div>
                </section>
              </TabsPanel>

              {/* PULL REQUESTS TAB */}
              <TabsPanel
                value="prs"
                class="min-h-0 flex-1 overflow-y-auto p-4 space-y-5 data-[hidden]:hidden"
              >
                <section class="rounded-lg border border-border bg-card p-4 space-y-3 text-xs">
                  <h3 class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Watcher Rules
                  </h3>
                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label class="mb-1 block text-muted-foreground">
                        Ignored Authors (comma-separated)
                      </label>
                      <input
                        type="text"
                        value={joinListInput(cfg().ignoredAuthors)}
                        onInput={(e) => {
                          const list = splitListInput(e.currentTarget.value);
                          mutateCfg((c) => {
                            c.ignoredAuthors = list;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">
                        Failing CI Conclusions (comma-separated)
                      </label>
                      <input
                        type="text"
                        value={joinListInput(cfg().failingConclusions)}
                        onInput={(e) => {
                          const list = splitListInput(e.currentTarget.value);
                          mutateCfg((c) => {
                            c.failingConclusions = list;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                  </div>
                </section>

                <section class="rounded-lg border border-border bg-card p-4 space-y-3 text-xs">
                  <h3 class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    New Watch Defaults & Repo Roots
                  </h3>
                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div class="sm:col-span-2">
                      <label class="mb-1 block text-muted-foreground">
                        Repo Roots (comma-separated paths)
                      </label>
                      <input
                        type="text"
                        value={joinListInput(cfg().newWatch.repoRoots)}
                        onInput={(e) => {
                          const list = splitListInput(e.currentTarget.value);
                          mutateCfg((c) => {
                            c.newWatch.repoRoots = list;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">Default Model</label>
                      <input
                        type="text"
                        value={cfg().newWatch.model}
                        onInput={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.newWatch.model = val;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">Default Effort</label>
                      <input
                        type="text"
                        value={cfg().newWatch.effort}
                        onInput={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.newWatch.effort = val;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                  </div>
                  <div class="flex flex-wrap items-center gap-4 pt-1">
                    <label class="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={cfg().newWatch.onlyMine}
                        onChange={(e) => {
                          const checked = e.currentTarget.checked;
                          mutateCfg((c) => {
                            c.newWatch.onlyMine = checked;
                          });
                        }}
                      />
                      Only list my PRs
                    </label>
                    <label class="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={cfg().newWatch.startNow}
                        onChange={(e) => {
                          const checked = e.currentTarget.checked;
                          mutateCfg((c) => {
                            c.newWatch.startNow = checked;
                          });
                        }}
                      />
                      Start session immediately
                    </label>
                    <label class="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={cfg().newWatch.includeExisting}
                        onChange={(e) => {
                          const checked = e.currentTarget.checked;
                          mutateCfg((c) => {
                            c.newWatch.includeExisting = checked;
                          });
                        }}
                      />
                      Include existing comments/checks
                    </label>
                  </div>
                </section>

                <section class="rounded-lg border border-border bg-card p-4 space-y-3 text-xs">
                  <h3 class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Prompt Templates
                  </h3>
                  <div>
                    <label class="mb-1 block text-muted-foreground">Fix Prompt Template</label>
                    <textarea
                      rows={6}
                      value={cfg().fixPromptTemplate}
                      onInput={(e) => {
                        const val = e.currentTarget.value;
                        mutateCfg((c) => {
                          c.fixPromptTemplate = val;
                        });
                      }}
                      class={`${TEXTAREA_CLS} font-mono`}
                    />
                  </div>
                  <div>
                    <label class="mb-1 block text-muted-foreground">Intro Prompt Template</label>
                    <textarea
                      rows={5}
                      value={cfg().introPromptTemplate}
                      onInput={(e) => {
                        const val = e.currentTarget.value;
                        mutateCfg((c) => {
                          c.introPromptTemplate = val;
                        });
                      }}
                      class={`${TEXTAREA_CLS} font-mono`}
                    />
                  </div>
                </section>
              </TabsPanel>

              {/* JIRA TAB */}
              <TabsPanel
                value="jira"
                class="min-h-0 flex-1 overflow-y-auto p-4 space-y-5 data-[hidden]:hidden"
              >
                <section class="rounded-lg border border-border bg-card p-4 space-y-3 text-xs">
                  <div class="flex items-center justify-between">
                    <h3 class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Jira Integration
                    </h3>
                    <label class="flex items-center gap-1.5 font-medium cursor-pointer">
                      <input
                        type="checkbox"
                        checked={cfg().jira.enabled}
                        onChange={(e) => {
                          const checked = e.currentTarget.checked;
                          mutateCfg((c) => {
                            c.jira.enabled = checked;
                          });
                        }}
                      />
                      Enabled
                    </label>
                  </div>

                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div>
                      <label class="mb-1 block text-muted-foreground">CLI Command</label>
                      <input
                        type="text"
                        value={cfg().jira.command}
                        onInput={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.jira.command = val;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">
                        Poll Interval (sec, ≥ 60)
                      </label>
                      <input
                        type="number"
                        min={60}
                        value={cfg().jira.pollIntervalSec}
                        onInput={(e) => {
                          const n = Number(e.currentTarget.value) || 60;
                          mutateCfg((c) => {
                            c.jira.pollIntervalSec = n;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">Label</label>
                      <input
                        type="text"
                        value={cfg().jira.label}
                        onInput={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.jira.label = val;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">Mode</label>
                      <select
                        value={cfg().jira.mode}
                        onChange={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.jira.mode = val;
                          });
                        }}
                        class={INPUT_CLS}
                      >
                        <option value="pr-watch">pr-watch</option>
                        <option value="pr">pr</option>
                        <option value="plan">plan</option>
                      </select>
                    </div>
                    <div class="sm:col-span-2">
                      <label class="mb-1 block text-muted-foreground">Working Directory</label>
                      <input
                        type="text"
                        value={cfg().jira.cwd}
                        onInput={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.jira.cwd = val;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                    <div class="sm:col-span-3">
                      <label class="mb-1 block text-muted-foreground">
                        Pick-up Statuses (comma-separated, non-empty)
                      </label>
                      <input
                        type="text"
                        value={joinListInput(cfg().jira.statuses)}
                        onInput={(e) => {
                          const list = splitListInput(e.currentTarget.value);
                          mutateCfg((c) => {
                            c.jira.statuses = list;
                          });
                        }}
                        class={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">Transition To</label>
                      <input
                        type="text"
                        value={cfg().jira.transitionTo}
                        onInput={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.jira.transitionTo = val;
                          });
                        }}
                        class={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">Review Status</label>
                      <input
                        type="text"
                        value={cfg().jira.reviewStatus}
                        onInput={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.jira.reviewStatus = val;
                          });
                        }}
                        class={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">Merged Status</label>
                      <input
                        type="text"
                        value={cfg().jira.mergedStatus}
                        onInput={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.jira.mergedStatus = val;
                          });
                        }}
                        class={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">Closed Status</label>
                      <input
                        type="text"
                        value={cfg().jira.closedStatus}
                        onInput={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.jira.closedStatus = val;
                          });
                        }}
                        class={INPUT_CLS}
                      />
                    </div>
                    <div class="sm:col-span-2">
                      <label class="mb-1 block text-muted-foreground">
                        Final Statuses (comma-separated)
                      </label>
                      <input
                        type="text"
                        value={joinListInput(cfg().jira.finalStatuses)}
                        onInput={(e) => {
                          const list = splitListInput(e.currentTarget.value);
                          mutateCfg((c) => {
                            c.jira.finalStatuses = list;
                          });
                        }}
                        class={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">Model</label>
                      <input
                        type="text"
                        value={cfg().jira.model}
                        onInput={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.jira.model = val;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">Effort</label>
                      <input
                        type="text"
                        value={cfg().jira.effort}
                        onInput={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.jira.effort = val;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                  </div>

                  <div>
                    <label class="mb-1 block text-muted-foreground">Ticket Prompt Template</label>
                    <textarea
                      rows={6}
                      value={cfg().jira.promptTemplate}
                      onInput={(e) => {
                        const val = e.currentTarget.value;
                        mutateCfg((c) => {
                          c.jira.promptTemplate = val;
                        });
                      }}
                      class={`${TEXTAREA_CLS} font-mono`}
                    />
                  </div>
                </section>
              </TabsPanel>

              {/* ROUTINES TAB */}
              <TabsPanel
                value="routines"
                class="min-h-0 flex-1 overflow-y-auto p-4 space-y-5 data-[hidden]:hidden"
              >
                <section class="rounded-lg border border-border bg-card p-4 space-y-3 text-xs">
                  <div class="flex items-center justify-between">
                    <h3 class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Routines Scheduler
                    </h3>
                    <label class="flex items-center gap-1.5 font-medium cursor-pointer">
                      <input
                        type="checkbox"
                        checked={cfg().routines.enabled}
                        onChange={(e) => {
                          const checked = e.currentTarget.checked;
                          mutateCfg((c) => {
                            c.routines.enabled = checked;
                          });
                        }}
                      />
                      Enabled
                    </label>
                  </div>

                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div>
                      <label class="mb-1 block text-muted-foreground">
                        Tick Interval (sec, 10–300)
                      </label>
                      <input
                        type="number"
                        min={10}
                        max={300}
                        value={cfg().routines.tickSec}
                        onInput={(e) => {
                          const n = Number(e.currentTarget.value) || 30;
                          mutateCfg((c) => {
                            c.routines.tickSec = n;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">Session Policy</label>
                      <select
                        value={cfg().routines.session}
                        onChange={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.routines.session = val;
                          });
                        }}
                        class={INPUT_CLS}
                      >
                        <option value="new">new (fresh session each run)</option>
                        <option value="reuse">reuse (existing session)</option>
                      </select>
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">Overlap Policy</label>
                      <select
                        value={cfg().routines.overlap}
                        onChange={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.routines.overlap = val;
                          });
                        }}
                        class={INPUT_CLS}
                      >
                        <option value="skip">skip</option>
                        <option value="queue">queue</option>
                      </select>
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">Default Model</label>
                      <input
                        type="text"
                        value={cfg().routines.model}
                        onInput={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.routines.model = val;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-muted-foreground">Default Effort</label>
                      <input
                        type="text"
                        value={cfg().routines.effort}
                        onInput={(e) => {
                          const val = e.currentTarget.value;
                          mutateCfg((c) => {
                            c.routines.effort = val;
                          });
                        }}
                        class={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                  </div>

                  <div>
                    <label class="mb-1 block text-muted-foreground">Routine Prompt Template</label>
                    <textarea
                      rows={6}
                      value={cfg().routines.promptTemplate}
                      onInput={(e) => {
                        const val = e.currentTarget.value;
                        mutateCfg((c) => {
                          c.routines.promptTemplate = val;
                        });
                      }}
                      class={`${TEXTAREA_CLS} font-mono`}
                    />
                  </div>
                </section>
              </TabsPanel>
            </Tabs>
          )}
        </Show>
      </div>
    </div>
  );
}
