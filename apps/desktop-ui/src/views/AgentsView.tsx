import { For, Show, createSignal, createStore, onSettled } from "solid-js";
import { api } from "../lib/api";
import type {
  AgentDiagnostic,
  AgentKind,
  InstallAdapterResult,
  MultiplexerInfo,
  TerminalSummary,
} from "@sentinel/ui-kit/daemon";
import { Badge, INPUT_CLS, UiButton } from "../components/ui/primitives";

interface AgentDraft {
  command: string;
  acpCommand: string;
  dirty: boolean;
}

export function AgentsView(props: {
  onAttachedTerminal: (term: TerminalSummary) => void;
  onConfigUpdated: () => Promise<void>;
  onError: (msg: string) => void;
}) {
  const [diagnostics, setDiagnostics] = createSignal<AgentDiagnostic[]>([]);
  const [multiplexers, setMultiplexers] = createSignal<MultiplexerInfo[]>([]);
  const [loadingAgents, setLoadingAgents] = createSignal(true);
  const [loadingMux, setLoadingMux] = createSignal(true);

  const [drafts, setDrafts] = createStore<Record<string, AgentDraft>>({});
  const [savingAgent, setSavingAgent] = createSignal<Record<string, boolean>>({});
  const [savedNotice, setSavedNotice] = createSignal<Record<string, string>>({});
  const [installingAgent, setInstallingAgent] = createSignal<Record<string, boolean>>({});
  const [installResults, setInstallResults] = createSignal<
    Record<string, InstallAdapterResult | undefined>
  >({});
  const [attachingKey, setAttachingKey] = createSignal<string | null>(null);

  function syncDraftsFromDiagnostics(list: AgentDiagnostic[], force = false) {
    setDrafts((d) => {
      for (const item of list) {
        const existing = d[item.agent];
        if (force || !existing || !existing.dirty) {
          d[item.agent] = {
            command: item.cli_command,
            acpCommand: item.acp_command.join(" "),
            dirty: false,
          };
        }
      }
    });
  }

  async function loadDiagnostics(forceDrafts = false) {
    setLoadingAgents(true);
    try {
      const list = await api.agentDiagnostics();
      setDiagnostics(list);
      syncDraftsFromDiagnostics(list, forceDrafts);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingAgents(false);
    }
  }

  async function loadMultiplexers() {
    setLoadingMux(true);
    try {
      const list = await api.listMultiplexers();
      setMultiplexers(list);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMux(false);
    }
  }

  async function refreshAll() {
    await Promise.all([loadDiagnostics(false), loadMultiplexers()]);
  }

  onSettled(() => {
    void refreshAll();
  });

  async function handleSaveAgentConfig(agent: AgentKind) {
    const draft = drafts[agent];
    if (!draft) return;

    const acpTokens = draft.acpCommand
      .trim()
      .split(/\s+/)
      .filter(Boolean);

    setSavingAgent((prev) => ({ ...prev, [agent]: true }));
    setSavedNotice((prev) => {
      const next = { ...prev };
      delete next[agent];
      return next;
    });

    try {
      await api.updateAgentConfig(agent, {
        command: draft.command.trim() || undefined,
        acp_command: acpTokens.length > 0 ? acpTokens : null,
      });
      await loadDiagnostics(true);
      await props.onConfigUpdated();
      setSavedNotice((prev) => ({ ...prev, [agent]: "Saved" }));
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingAgent((prev) => ({ ...prev, [agent]: false }));
    }
  }

  async function handleResetAcpOverride(agent: AgentKind) {
    const draft = drafts[agent];
    setSavingAgent((prev) => ({ ...prev, [agent]: true }));
    try {
      await api.updateAgentConfig(agent, {
        command: draft?.command.trim() || undefined,
        acp_command: null,
      });
      await loadDiagnostics(true);
      await props.onConfigUpdated();
      setSavedNotice((prev) => ({ ...prev, [agent]: "Reset to default" }));
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingAgent((prev) => ({ ...prev, [agent]: false }));
    }
  }

  async function handleInstallAdapter(agent: AgentKind) {
    setInstallingAgent((prev) => ({ ...prev, [agent]: true }));
    try {
      const result = await api.installAgentAdapter(agent);
      setInstallResults((prev) => ({ ...prev, [agent]: result }));
      await loadDiagnostics(false);
      await props.onConfigUpdated();
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setInstallingAgent((prev) => ({ ...prev, [agent]: false }));
    }
  }

  async function handleAttachMux(name: string, target?: string) {
    const key = `${name}:${target ?? ""}`;
    setAttachingKey(key);
    try {
      const term = await api.attachMultiplexer(name, {
        target: target ?? null,
      });
      props.onAttachedTerminal(term);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setAttachingKey(null);
    }
  }

  return (
    <div class="flex h-full min-h-0 flex-col overflow-hidden">
      {/* Header */}
      <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/40 px-4 py-2">
        <div class="flex items-center gap-2">
          <h2 class="text-sm font-semibold">Agents Diagnostics & Multiplexer Power-Ups</h2>
          <Badge variant="secondary">
            {diagnostics().filter((d) => d.acp_ready).length}/{diagnostics().length || 4} ACP ready
          </Badge>
          <Badge variant="secondary">
            {multiplexers().filter((m) => m.available).length} mux available
          </Badge>
        </div>
        <UiButton
          variant="outline"
          size="sm"
          disabled={loadingAgents() || loadingMux()}
          onClick={() => void refreshAll()}
        >
          {loadingAgents() || loadingMux() ? "Refreshing…" : "Refresh Diagnostics"}
        </UiButton>
      </div>

      {/* Scrollable Body */}
      <div class="flex-1 space-y-6 overflow-y-auto p-4">
        {/* TOP SECTION: AGENTS DIAGNOSTICS */}
        <section class="space-y-3">
          <div class="flex items-center justify-between">
            <div>
              <h3 class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Agents Diagnostics
              </h3>
              <p class="mt-0.5 text-xs text-muted-foreground">
                Inspect CLI binaries, versions, and ACP adapter readiness for Antigravity, OpenCode,
                Codex, and Claude Code.
              </p>
            </div>
            <UiButton
              size="sm"
              variant="ghost"
              disabled={loadingAgents()}
              onClick={() => void loadDiagnostics(false)}
            >
              Re-probe Agents
            </UiButton>
          </div>

          <Show
            when={!loadingAgents() || diagnostics().length > 0}
            fallback={
              <div class="rounded-lg border border-border bg-card p-4 text-xs text-muted-foreground">
                Probing agent CLIs and ACP adapters…
              </div>
            }
          >
            <div class="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <For each={diagnostics()} keyed={(d) => d.agent}>
                {(diag) => {
                  const agentKey = () => diag().agent;
                  const draft = () =>
                    drafts[agentKey()] ?? {
                      command: diag().cli_command,
                      acpCommand: diag().acp_command.join(" "),
                      dirty: false,
                    };
                  const installRes = () => installResults()[agentKey()];
                  const isInstalling = () => Boolean(installingAgent()[agentKey()]);
                  const isSaving = () => Boolean(savingAgent()[agentKey()]);

                  return (
                    <div class="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 text-xs">
                      {/* Card Header */}
                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <div class="flex items-center gap-2 min-w-0">
                          <span class="font-semibold text-sm text-foreground">
                            {diag().display_name}
                          </span>
                          <span class="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                            {diag().agent}
                          </span>
                        </div>
                        <div class="flex flex-wrap items-center gap-1.5">
                          <Badge variant={diag().cli_found ? "success" : "destructive"}>
                            {diag().cli_found ? "CLI ready" : "CLI missing"}
                          </Badge>
                          <Badge variant={diag().acp_ready ? "success" : "warning"}>
                            {diag().acp_ready ? "ACP ready" : "ACP missing"}
                          </Badge>
                        </div>
                      </div>

                      {/* Detected Info */}
                      <div class="space-y-1.5 rounded-md border border-border/70 bg-background/60 p-2.5 text-[11px]">
                        <div class="flex items-baseline justify-between gap-2">
                          <span class="shrink-0 text-muted-foreground">CLI Path</span>
                          <span
                            class="truncate font-mono text-foreground"
                            title={diag().cli_path ?? undefined}
                          >
                            {diag().cli_path ?? "not found on PATH"}
                          </span>
                        </div>
                        <div class="flex items-baseline justify-between gap-2">
                          <span class="shrink-0 text-muted-foreground">Version</span>
                          <span
                            class="truncate font-mono text-foreground"
                            title={diag().cli_version ?? undefined}
                          >
                            {diag().cli_version ?? "—"}
                          </span>
                        </div>
                        <div class="flex items-baseline justify-between gap-2">
                          <span class="shrink-0 text-muted-foreground">ACP Command</span>
                          <span class="truncate font-mono text-sky-300">
                            {diag().acp_command.join(" ") || "—"}
                          </span>
                        </div>
                        <Show when={diag().adapter_bin}>
                          {(bin) => (
                            <div class="flex items-center justify-between gap-2">
                              <span class="shrink-0 text-muted-foreground">ACP Adapter</span>
                              <div class="flex items-center gap-1.5 min-w-0">
                                <span class="truncate font-mono text-foreground">{bin()}</span>
                                <Badge variant={diag().adapter_installed ? "success" : "warning"}>
                                  {diag().adapter_installed ? "installed" : "missing"}
                                </Badge>
                              </div>
                            </div>
                          )}
                        </Show>
                      </div>

                      {/* Install Hint & Auto-Install Button */}
                      <Show when={diag().install_hint && !diag().acp_ready}>
                        <div class="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-200">
                          <span class="font-medium">Hint: </span>
                          <span class="font-mono">{diag().install_hint}</span>
                        </div>
                      </Show>

                      <Show when={diag().can_auto_install && !diag().adapter_installed}>
                        <div class="flex items-center justify-between gap-2 rounded-md border border-border/80 bg-muted/40 px-3 py-2">
                          <span class="text-[11px] text-muted-foreground">
                            Adapter can be installed automatically via npm/bun.
                          </span>
                          <UiButton
                            size="sm"
                            variant="default"
                            disabled={isInstalling()}
                            onClick={() => void handleInstallAdapter(agentKey())}
                          >
                            {isInstalling() ? "Installing…" : "Install Adapter"}
                          </UiButton>
                        </div>
                      </Show>

                      {/* Install Result Output */}
                      <Show when={installRes()}>
                        {(res) => (
                          <div
                            class={[
                              "rounded-md border p-2.5 space-y-1.5 text-[11px]",
                              res().ok
                                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
                                : "border-red-500/30 bg-red-500/10 text-red-200",
                            ]}
                          >
                            <div class="flex items-center justify-between gap-2">
                              <span class="font-medium">
                                {res().ok ? "Adapter installed" : "Install failed"}
                              </span>
                              <span class="truncate font-mono text-[10px] opacity-80">
                                {res().command}
                              </span>
                            </div>
                            <Show when={res().error}>
                              {(err) => <div class="text-red-300">{err()}</div>}
                            </Show>
                            <Show when={res().output.trim().length > 0}>
                              <pre class="max-h-32 overflow-auto rounded bg-background/80 p-2 font-mono text-[10px] text-muted-foreground whitespace-pre-wrap">
                                {res().output}
                              </pre>
                            </Show>
                          </div>
                        )}
                      </Show>

                      {/* Inline Editable Overrides */}
                      <div class="grid grid-cols-1 gap-2 border-t border-border/60 pt-3 sm:grid-cols-2">
                        <div>
                          <label class="mb-1 block text-[11px] text-muted-foreground">
                            CLI Command Override
                          </label>
                          <input
                            type="text"
                            value={draft().command}
                            onInput={(e) => {
                              const val = e.currentTarget.value;
                              setDrafts((d) => {
                                const cur = d[agentKey()] ?? {
                                  command: diag().cli_command,
                                  acpCommand: diag().acp_command.join(" "),
                                  dirty: false,
                                };
                                d[agentKey()] = { ...cur, command: val, dirty: true };
                              });
                            }}
                            placeholder={diag().agent}
                            class={`${INPUT_CLS} font-mono`}
                          />
                        </div>
                        <div>
                          <label class="mb-1 block text-[11px] text-muted-foreground">
                            ACP Command Override (space-separated)
                          </label>
                          <input
                            type="text"
                            value={draft().acpCommand}
                            onInput={(e) => {
                              const val = e.currentTarget.value;
                              setDrafts((d) => {
                                const cur = d[agentKey()] ?? {
                                  command: diag().cli_command,
                                  acpCommand: diag().acp_command.join(" "),
                                  dirty: false,
                                };
                                d[agentKey()] = { ...cur, acpCommand: val, dirty: true };
                              });
                            }}
                            placeholder="leave blank for default"
                            class={`${INPUT_CLS} font-mono`}
                          />
                        </div>
                      </div>

                      <div class="flex items-center justify-between gap-2 pt-0.5">
                        <Show
                          when={savedNotice()[agentKey()]}
                          fallback={<span class="text-[11px] text-muted-foreground" />}
                        >
                          {(msg) => <span class="text-[11px] text-emerald-400">{msg()}</span>}
                        </Show>
                        <div class="flex items-center gap-1.5">
                          <UiButton
                            size="sm"
                            variant="ghost"
                            disabled={isSaving()}
                            onClick={() => void handleResetAcpOverride(agentKey())}
                          >
                            Reset ACP
                          </UiButton>
                          <UiButton
                            size="sm"
                            variant="secondary"
                            disabled={isSaving()}
                            onClick={() => void handleSaveAgentConfig(agentKey())}
                          >
                            {isSaving() ? "Saving…" : "Save Override"}
                          </UiButton>
                        </div>
                      </div>
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>
        </section>

        {/* BOTTOM SECTION: MULTIPLEXER POWER-UPS */}
        <section class="space-y-3 border-t border-border pt-5">
          <div class="flex items-center justify-between">
            <div>
              <h3 class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Multiplexer Power-Ups
              </h3>
              <p class="mt-0.5 text-xs text-muted-foreground">
                Discover external Rex, Herdr, hc, and tmux sessions and attach directly inside the
                embedded libghostty-vt terminal drawer.
              </p>
            </div>
            <UiButton
              size="sm"
              variant="ghost"
              disabled={loadingMux()}
              onClick={() => void loadMultiplexers()}
            >
              Rescan Multiplexers
            </UiButton>
          </div>

          <Show
            when={!loadingMux() || multiplexers().length > 0}
            fallback={
              <div class="rounded-lg border border-border bg-card p-4 text-xs text-muted-foreground">
                Scanning Rex, Herdr, hc, and tmux…
              </div>
            }
          >
            <div class="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <For each={multiplexers()} keyed={(m) => m.name}>
                {(mux) => (
                  <div class="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 text-xs">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <div class="flex items-center gap-2">
                        <span class="font-mono text-sm font-semibold text-foreground">
                          {mux().name}
                        </span>
                        <Badge variant={mux().available ? "success" : "secondary"}>
                          {mux().available ? "available" : "unavailable"}
                        </Badge>
                        <Show when={mux().supports_embed_attach && mux().available}>
                          <Badge variant="info">embeddable</Badge>
                        </Show>
                      </div>

                      <Show when={mux().available && mux().supports_embed_attach}>
                        <UiButton
                          size="sm"
                          variant="outline"
                          disabled={attachingKey() === `${mux().name}:`}
                          onClick={() => void handleAttachMux(mux().name)}
                        >
                          {attachingKey() === `${mux().name}:`
                            ? "Attaching…"
                            : "Attach in Embedded Terminal"}
                        </UiButton>
                      </Show>
                    </div>

                    <div class="text-[11px] text-muted-foreground">{mux().detail}</div>

                    <Show
                      when={mux().sessions.length > 0}
                      fallback={
                        <div class="rounded-md border border-dashed border-border/80 px-3 py-2 text-[11px] text-muted-foreground">
                          {mux().available
                            ? "No active external sessions detected."
                            : "Multiplexer not detected on this host."}
                        </div>
                      }
                    >
                      <div class="space-y-1.5">
                        <div class="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                          Live External Sessions ({mux().sessions.length})
                        </div>
                        <For each={mux().sessions} keyed={(s) => s.id}>
                          {(sess) => {
                            const key = () => `${mux().name}:${sess().id}`;
                            return (
                              <div class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-background/60 px-2.5 py-2">
                                <div class="min-w-0 flex-1">
                                  <div class="truncate font-mono text-xs font-medium text-foreground">
                                    {sess().label}
                                  </div>
                                  <Show when={sess().detail}>
                                    {(det) => (
                                      <div class="truncate text-[11px] text-muted-foreground">
                                        {det()}
                                      </div>
                                    )}
                                  </Show>
                                </div>
                                <Show when={mux().supports_embed_attach}>
                                  <UiButton
                                    size="sm"
                                    variant="default"
                                    disabled={attachingKey() === key()}
                                    onClick={() => void handleAttachMux(mux().name, sess().id)}
                                  >
                                    {attachingKey() === key()
                                      ? "Attaching…"
                                      : "Attach in Embedded Terminal"}
                                  </UiButton>
                                </Show>
                              </div>
                            );
                          }}
                        </For>
                      </div>
                    </Show>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </section>
      </div>
    </div>
  );
}
