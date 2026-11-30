import { For, Show, createSignal, createStore, onSettled } from "solid-js";
import type { ShellView } from "../../app/SentinelApp";
import { useToasts } from "../../app/toasts";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { AgentDiagnostic, AgentKind, InstallAdapterResult, MultiplexerInfo } from "../../daemon/generated/protocol";
import { upsertTerminal } from "../../daemon/state";
import { useFeatures } from "../context";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface AgentDraft {
  command: string;
  acpCommand: string;
  dirty: boolean;
}

const draftOf = (d: AgentDiagnostic): AgentDraft => ({ command: d.cli_command, acpCommand: d.acp_command.join(" "), dirty: false });

function AgentCard(props: {
  diag: AgentDiagnostic;
  draft: AgentDraft;
  onDraft: (patch: Partial<AgentDraft>) => void;
  onSaved: () => Promise<void>;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [saving, setSaving] = createSignal(false);
  const [installing, setInstalling] = createSignal(false);
  const [install, setInstall] = createSignal<InstallAdapterResult | null>(null);
  const [notice, setNotice] = createSignal<string | null>(null);
  const agent = () => props.diag.agent;

  async function save(resetAcp: boolean) {
    const acp = props.draft.acpCommand.trim().split(/\s+/).filter(Boolean);
    setSaving(true);
    setNotice(null);
    try {
      await daemon.api.updateAgentConfig(agent(), {
        command: props.draft.command.trim() || null,
        acp_command: resetAcp || acp.length === 0 ? null : acp,
      });
      await props.onSaved();
      setNotice(resetAcp ? "Reset to default" : "Saved");
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setSaving(false);
    }
  }

  async function installAdapter() {
    setInstalling(true);
    try {
      setInstall(await daemon.api.installAgentAdapter(agent()));
      await props.onSaved();
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setInstalling(false);
    }
  }

  return (
    <div data-agent={agent()} class="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 text-xs">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex min-w-0 items-center gap-2">
          <span class="text-sm font-semibold text-foreground">{props.diag.display_name}</span>
          <span class="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">{agent()}</span>
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <Badge variant={props.diag.cli_found ? "success" : "destructive"}>{props.diag.cli_found ? "CLI ready" : "CLI missing"}</Badge>
          <Badge variant={props.diag.acp_ready ? "success" : "warning"}>{props.diag.acp_ready ? "ACP ready" : "ACP missing"}</Badge>
        </div>
      </div>

      <div class="space-y-1.5 rounded-md border border-border/70 bg-background/60 p-2.5 text-[11px]">
        <Row label="CLI path" value={props.diag.cli_path ?? "not found on PATH"} />
        <Row label="Version" value={props.diag.cli_version ?? "—"} />
        <Row label="ACP command" value={props.diag.acp_command.join(" ") || "—"} accent />
        <Show when={props.diag.adapter_bin}>
          {(bin) => (
            <div class="flex items-center justify-between gap-2">
              <span class="shrink-0 text-muted-foreground">ACP adapter</span>
              <div class="flex min-w-0 items-center gap-1.5">
                <span class="truncate font-mono text-foreground">{bin()}</span>
                <Badge variant={props.diag.adapter_installed ? "success" : "warning"}>{props.diag.adapter_installed ? "installed" : "missing"}</Badge>
              </div>
            </div>
          )}
        </Show>
      </div>

      <Show when={props.diag.install_hint && !props.diag.acp_ready}>
        <div class="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-200">
          <span class="font-medium">Hint: </span>
          <span class="break-all font-mono">{props.diag.install_hint}</span>
        </div>
      </Show>

      <Show when={props.diag.can_auto_install && !props.diag.adapter_installed}>
        <div class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/80 bg-muted/40 px-3 py-2">
          <span class="text-[11px] text-muted-foreground">The adapter can be installed with npm/bun.</span>
          <UiButton size="sm" disabled={installing()} onClick={() => void installAdapter()}>
            {installing() ? "Installing…" : "Install adapter"}
          </UiButton>
        </div>
      </Show>

      <Show when={install()}>
        {(res) => (
          <div
            data-install-result={res().ok ? "ok" : "failed"}
            class={[
              "space-y-1.5 rounded-md border p-2.5 text-[11px]",
              res().ok ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200" : "border-red-500/30 bg-red-500/10 text-red-200",
            ].join(" ")}
          >
            <div class="flex items-center justify-between gap-2">
              <span class="font-medium">{res().ok ? "Adapter installed" : "Install failed"}</span>
              <span class="truncate font-mono text-[10px] opacity-80">{res().command}</span>
            </div>
            <Show when={res().error}>{(err) => <div class="text-red-300">{err()}</div>}</Show>
            <Show when={res().output.trim().length > 0}>
              <pre class="max-h-32 overflow-auto whitespace-pre-wrap rounded bg-background/80 p-2 font-mono text-[10px] text-muted-foreground">{res().output}</pre>
            </Show>
          </div>
        )}
      </Show>

      <div class="grid grid-cols-1 gap-2 border-t border-border/60 pt-3 sm:grid-cols-2">
        <label class="block">
          <span class="mb-1 block text-[11px] text-muted-foreground">CLI command</span>
          <input
            type="text"
            name={`${agent()}-command`}
            value={props.draft.command}
            onInput={(e) => props.onDraft({ command: e.currentTarget.value, dirty: true })}
            placeholder={agent()}
            autocapitalize="off"
            spellcheck={false}
            class={`${INPUT_CLS} font-mono`}
          />
        </label>
        <label class="block">
          <span class="mb-1 block text-[11px] text-muted-foreground">ACP command (space-separated)</span>
          <input
            type="text"
            name={`${agent()}-acp`}
            value={props.draft.acpCommand}
            onInput={(e) => props.onDraft({ acpCommand: e.currentTarget.value, dirty: true })}
            placeholder="blank for the default"
            autocapitalize="off"
            spellcheck={false}
            class={`${INPUT_CLS} font-mono`}
          />
        </label>
      </div>
      <div class="flex items-center justify-between gap-2">
        <span class="text-[11px] text-emerald-400">{notice() ?? ""}</span>
        <div class="flex items-center gap-1.5">
          <UiButton size="sm" variant="ghost" disabled={saving()} onClick={() => void save(true)}>
            Reset ACP
          </UiButton>
          <UiButton size="sm" variant="secondary" disabled={saving() || !props.draft.dirty} onClick={() => void save(false)}>
            {saving() ? "Saving…" : "Save"}
          </UiButton>
        </div>
      </div>
    </div>
  );
}

function Row(props: { label: string; value: string; accent?: boolean }) {
  return (
    <div class="flex items-baseline justify-between gap-2">
      <span class="shrink-0 text-muted-foreground">{props.label}</span>
      <span class={["truncate font-mono", props.accent ? "text-sky-300" : "text-foreground"].join(" ")} title={props.value}>
        {props.value}
      </span>
    </div>
  );
}

function MuxCard(props: { mux: MultiplexerInfo }) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const { slots } = useFeatures();
  const [attaching, setAttaching] = createSignal<string | null>(null);
  const embeddable = () => props.mux.available && props.mux.supports_embed_attach;

  async function attach(target?: string) {
    setAttaching(target ?? "");
    try {
      const term = await daemon.api.attachMultiplexer(props.mux.name, { target: target ?? null });
      daemon.update((d) => upsertTerminal(d, term, "start"));
      slots.onTerminalCreated?.(term);
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setAttaching(null);
    }
  }

  return (
    <div data-mux={props.mux.name} class="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 text-xs">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <span class="font-mono text-sm font-semibold text-foreground">{props.mux.name}</span>
          <Badge variant={props.mux.available ? "success" : "secondary"}>{props.mux.available ? "available" : "unavailable"}</Badge>
          <Show when={embeddable()}>
            <Badge variant="info">embeddable</Badge>
          </Show>
        </div>
        <Show when={embeddable()}>
          <UiButton size="sm" variant="outline" disabled={attaching() === ""} onClick={() => void attach()}>
            {attaching() === "" ? "Attaching…" : "Attach"}
          </UiButton>
        </Show>
      </div>
      <div class="text-[11px] text-muted-foreground">{props.mux.detail}</div>
      <Show
        when={props.mux.sessions.length > 0}
        fallback={
          <div class="rounded-md border border-dashed border-border/80 px-3 py-2 text-[11px] text-muted-foreground">
            {props.mux.available ? "No external sessions found." : "Not found on this host."}
          </div>
        }
      >
        <div class="space-y-1.5">
          <div class="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Sessions ({props.mux.sessions.length})</div>
          <For each={props.mux.sessions} keyed={(s) => s.id}>
            {(sess) => (
              <div
                data-mux-session={sess().id}
                class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-background/60 px-2.5 py-2"
              >
                <div class="min-w-0 flex-1">
                  <div class="truncate font-mono text-xs font-medium text-foreground">{sess().label}</div>
                  <Show when={sess().detail}>{(d) => <div class="truncate text-[11px] text-muted-foreground">{d()}</div>}</Show>
                </div>
                <Show when={props.mux.supports_embed_attach}>
                  <UiButton size="sm" disabled={attaching() === sess().id} onClick={() => void attach(sess().id)}>
                    {attaching() === sess().id ? "Attaching…" : "Attach"}
                  </UiButton>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

/**
 * Agent CLI and ACP adapter diagnostics with per-agent command overrides and adapter install,
 * and the external multiplexers whose sessions can be attached as embedded terminals (they go
 * to `slots.onTerminalCreated`).
 */
export function AgentsView() {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [diagnostics, setDiagnostics] = createSignal<AgentDiagnostic[]>([]);
  const [muxes, setMuxes] = createSignal<MultiplexerInfo[]>([]);
  const [loadingAgents, setLoadingAgents] = createSignal(true);
  const [loadingMux, setLoadingMux] = createSignal(true);
  const [drafts, setDrafts] = createStore<Record<string, AgentDraft>>({});

  async function loadAgents(resetDrafts = false) {
    setLoadingAgents(true);
    try {
      const list = await daemon.api.agentDiagnostics();
      setDiagnostics(list);
      setDrafts((d) => {
        for (const item of list) if (resetDrafts || !d[item.agent]?.dirty) d[item.agent] = draftOf(item);
      });
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setLoadingAgents(false);
    }
  }

  async function loadMux() {
    setLoadingMux(true);
    try {
      setMuxes(await daemon.api.listMultiplexers());
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setLoadingMux(false);
    }
  }

  const refresh = () => Promise.all([loadAgents(), loadMux()]);
  onSettled(() => void refresh());

  const draftFor = (d: AgentDiagnostic) => drafts[d.agent] ?? draftOf(d);
  const patchDraft = (agent: AgentKind, base: AgentDiagnostic, patch: Partial<AgentDraft>) =>
    setDrafts((d) => {
      d[agent] = { ...(d[agent] ?? draftOf(base)), ...patch };
    });

  return (
    <div data-agents-view="" class="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      <header class="safe-top flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/40 px-4 py-2">
        <div class="flex flex-wrap items-center gap-2">
          <h2 class="text-sm font-semibold">Agents & multiplexers</h2>
          <Badge variant="secondary">
            {diagnostics().filter((d) => d.acp_ready).length}/{diagnostics().length || 4} ACP ready
          </Badge>
          <Badge variant="secondary">{muxes().filter((m) => m.available).length} mux</Badge>
        </div>
        <UiButton variant="outline" size="sm" disabled={loadingAgents() || loadingMux()} onClick={() => void refresh()}>
          {loadingAgents() || loadingMux() ? "Refreshing…" : "Refresh"}
        </UiButton>
      </header>
      <div class="scroll-touch min-h-0 flex-1 space-y-6 overflow-y-auto p-3.5 lg:p-4">
        <section class="space-y-3">
          <div>
            <h3 class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Agents</h3>
            <p class="mt-0.5 text-xs text-muted-foreground">CLI binaries, versions and ACP adapter readiness.</p>
          </div>
          <Show
            when={!loadingAgents() || diagnostics().length > 0}
            fallback={<div class="rounded-lg border border-border bg-card p-4 text-xs text-muted-foreground">Probing agent CLIs and ACP adapters…</div>}
          >
            <div class="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <For each={diagnostics()} keyed={(d) => d.agent}>
                {(diag) => (
                  <AgentCard
                    diag={diag()}
                    draft={draftFor(diag())}
                    onDraft={(patch) => patchDraft(diag().agent, diag(), patch)}
                    onSaved={async () => {
                      await loadAgents(true);
                      void daemon.refreshStatus();
                    }}
                  />
                )}
              </For>
            </div>
          </Show>
        </section>
        <section class="space-y-3 border-t border-border pt-5">
          <div>
            <h3 class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Multiplexer power-ups</h3>
            <p class="mt-0.5 text-xs text-muted-foreground">Rex, Herdr, hc and tmux sessions, attached as embedded terminals.</p>
          </div>
          <Show
            when={!loadingMux() || muxes().length > 0}
            fallback={<div class="rounded-lg border border-border bg-card p-4 text-xs text-muted-foreground">Scanning multiplexers…</div>}
          >
            <div class="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <For each={muxes()} keyed={(m) => m.name}>
                {(mux) => <MuxCard mux={mux()} />}
              </For>
            </div>
          </Show>
        </section>
      </div>
    </div>
  );
}

export function agentsShellView(): ShellView {
  return {
    id: "agents",
    label: "Agents & Mux",
    icon: "◉",
    render: () => <AgentsView />,
  };
}
