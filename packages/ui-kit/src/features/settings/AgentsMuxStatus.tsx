import { For, Show, createEffect, createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useToasts } from "../../app/toasts";
import { AgentIcon } from "../../components/AgentIcon";
import { LeashLoader } from "../../components/LeashLoader";
import { Badge, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { AgentDiagnostic, AgentKind, InstallAdapterResult, MultiplexerInfo } from "../../daemon/generated/protocol";
import { normalizeHostId } from "../../daemon/hosts";
import { upsertTerminal } from "../../daemon/state";
import { sortAgents } from "../../lib/format";
import { useFeatures } from "../context";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function Row(props: { label: string; value: string; accent?: boolean }) {
  return (
    <div class="flex items-baseline justify-between gap-2">
      <span class="shrink-0 text-muted-foreground">{props.label}</span>
      <span class={["truncate font-mono", props.accent ? "text-action" : "text-foreground"].join(" ")} title={props.value}>
        {props.value}
      </span>
    </div>
  );
}

/** Shared hook to probe and refresh agent CLI/ACP diagnostics. */
export function useAgentDiagnostics(hostId?: () => string | undefined) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [diagnostics, setDiagnostics] = createSignal<AgentDiagnostic[]>([]);
  const [loading, setLoading] = createSignal(true);
  const currentHostId = () => normalizeHostId(hostId?.());

  async function refresh(targetHostId = currentHostId()) {
    setLoading(true);
    try {
      const list = await daemon.apiFor(targetHostId).agentDiagnostics();
      if (currentHostId() !== targetHostId) return;
      setDiagnostics(sortAgents(list, (d) => d.agent));
    } catch (err) {
      if (currentHostId() === targetHostId) toasts.error(message(err));
    } finally {
      if (currentHostId() === targetHostId) setLoading(false);
    }
  }
  createEffect(currentHostId, (hid) => {
    setDiagnostics([]);
    void refresh(hid);
  });

  const byAgent = (agent: AgentKind) => diagnostics().find((d) => d.agent === agent) ?? null;

  return { diagnostics, loading, refresh: () => refresh(currentHostId()), byAgent };
}

/**
 * Inline agent section for Settings › Agents: merges the agent's CLI/ACP diagnostics with its
 * config fields inside one flat section. When diagnostics report the agent is not installed
 * locally (`cli_found === false`), the section is truncated to a compact summary with an
 * optional Configure toggle for overriding paths.
 */
export function AgentSettingsBlock(props: {
  sectionId: string;
  agent: AgentKind;
  title: string;
  diag: AgentDiagnostic | null;
  hostId?: string;
  loading?: boolean;
  onInstalled: () => Promise<void>;
  children: JSX.Element;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [installing, setInstalling] = createSignal(false);
  const [install, setInstall] = createSignal<InstallAdapterResult | null>(null);
  const [expanded, setExpanded] = createSignal(false);

  const notInstalled = () => props.diag !== null && !props.diag.cli_found;
  const truncated = () => notInstalled() && !expanded();

  async function installAdapter() {
    setInstalling(true);
    try {
      setInstall(await daemon.apiFor(props.hostId).installAgentAdapter(props.agent));
      await props.onInstalled();
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setInstalling(false);
    }
  }

  return (
    <section
      data-settings-section={props.sectionId}
      data-agent={props.agent}
      data-agent-truncated={truncated() ? "true" : undefined}
      class="space-y-4 py-6 first:pt-0 last:pb-0"
    >
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <AgentIcon agent={props.agent} class="h-4 w-4" />
            <h3 class="text-sm font-semibold tracking-tight text-foreground">{props.title}</h3>
            <span class="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              {props.agent}
            </span>
            <Show when={props.diag}>
              {(d) => (
                <>
                  <Badge variant={d().cli_found ? "success" : "secondary"}>
                    {d().cli_found ? "CLI ready" : "Not installed"}
                  </Badge>
                  <Show when={d().cli_found}>
                    <Badge variant={d().acp_ready ? "success" : "warning"}>
                      {d().acp_ready ? "ACP ready" : "ACP missing"}
                    </Badge>
                  </Show>
                </>
              )}
            </Show>
            <Show when={!props.diag && props.loading}>
              <span class="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <LeashLoader class="h-3.5 w-3.5" />
                Checking…
              </span>
            </Show>
          </div>
          <Show
            when={props.diag}
            fallback={
              <p class="mt-1 text-xs text-muted-foreground">
                Command, ACP adapter and default model/effort for {props.title}.
              </p>
            }
          >
            {(d) => (
              <p class="mt-1 text-xs text-muted-foreground">
                <Show
                  when={d().cli_found}
                  fallback="Not found on PATH. Install the CLI locally or expand to set a custom command path."
                >
                  <span class="font-mono text-foreground/80">{d().cli_path}</span>
                  <Show when={d().cli_version}>{(v) => <span> · {v()}</span>}</Show>
                </Show>
              </p>
            )}
          </Show>
        </div>

        <Show when={notInstalled()}>
          <UiButton
            variant="ghost"
            size="sm"
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded() ? "Hide settings" : "Configure"}
          </UiButton>
        </Show>
      </div>

      <Show when={props.diag && (props.diag.cli_found || expanded()) ? props.diag : null}>
        {(d) => (
          <div class="space-y-2">
            <div class="grid grid-cols-1 gap-x-6 gap-y-1.5 rounded-lg border border-border/60 bg-muted/20 px-3 py-2.5 text-[11px] sm:grid-cols-2">
              <Row label="CLI path" value={d().cli_path ?? "not found on PATH"} />
              <Row label="Version" value={d().cli_version ?? "—"} />
              <Row label="ACP command" value={d().acp_command.join(" ") || "—"} accent />
              <Show when={d().adapter_bin}>
                {(bin) => (
                  <div class="flex items-center justify-between gap-2">
                    <span class="shrink-0 text-muted-foreground">ACP adapter</span>
                    <div class="flex min-w-0 items-center gap-1.5">
                      <span class="truncate font-mono text-foreground">{bin()}</span>
                      <Badge variant={d().adapter_installed ? "success" : "warning"}>
                        {d().adapter_installed ? "installed" : "missing"}
                      </Badge>
                    </div>
                  </div>
                )}
              </Show>
            </div>

            <Show when={d().install_hint && !d().acp_ready}>
              <div class="rounded-md border border-status-waiting/35 bg-status-waiting/10 px-2.5 py-2 text-[11px] text-status-waiting">
                <span class="font-medium">Hint: </span>
                <span class="break-all font-mono">{d().install_hint}</span>
              </div>
            </Show>

            <Show when={d().can_auto_install && !d().adapter_installed}>
              <div class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/80 bg-muted/40 px-3 py-2">
                <span class="text-[11px] text-muted-foreground">The adapter can be installed with npm/bun.</span>
                <UiButton size="sm" disabled={installing()} onClick={() => void installAdapter()}>
                  {installing() ? (
                    <>
                      <LeashLoader class="h-4 w-4" />
                      Installing…
                    </>
                  ) : (
                    "Install adapter"
                  )}
                </UiButton>
              </div>
            </Show>

            <Show when={install()}>
              {(res) => (
                <div
                  data-install-result={res().ok ? "ok" : "failed"}
                  class={[
                    "space-y-1.5 rounded-md border p-2.5 text-[11px]",
                    res().ok
                      ? "border-status-running/30 bg-status-running/10 text-status-running"
                      : "border-status-error/30 bg-status-error/10 text-status-error",
                  ].join(" ")}
                >
                  <div class="flex items-center justify-between gap-2">
                    <span class="font-medium">{res().ok ? "Adapter installed" : "Install failed"}</span>
                    <span class="truncate font-mono text-[10px] opacity-80">{res().command}</span>
                  </div>
                  <Show when={res().error}>{(err) => <div class="text-status-error">{err()}</div>}</Show>
                  <Show when={res().output.trim().length > 0}>
                    <pre class="max-h-32 overflow-auto whitespace-pre-wrap rounded bg-background/80 p-2 font-mono text-[10px] text-muted-foreground">
                      {res().output}
                    </pre>
                  </Show>
                </div>
              )}
            </Show>
          </div>
        )}
      </Show>

      <Show when={truncated() && props.diag?.install_hint}>
        {(hint) => (
          <div class="rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5 text-[11px] text-muted-foreground">
            <span class="font-medium text-foreground/80">Install: </span>
            <span class="break-all font-mono">{hint()}</span>
          </div>
        )}
      </Show>

      <Show when={!truncated()}>{props.children}</Show>
    </section>
  );
}

function AgentCard(props: { diag: AgentDiagnostic; hostId?: string; onInstalled: () => Promise<void> }) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [installing, setInstalling] = createSignal(false);
  const [install, setInstall] = createSignal<InstallAdapterResult | null>(null);
  const agent = () => props.diag.agent;

  async function installAdapter() {
    setInstalling(true);
    try {
      setInstall(await daemon.apiFor(props.hostId).installAgentAdapter(agent()));
      await props.onInstalled();
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setInstalling(false);
    }
  }

  return (
    <div data-agent={agent()} class="flex flex-col gap-3 rounded-lg border border-border/80 bg-background/60 p-3 text-xs">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex min-w-0 items-center gap-2">
          <AgentIcon agent={agent()} class="h-4 w-4" />
          <span class="text-sm font-semibold text-foreground">{props.diag.display_name}</span>
          <span class="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">{agent()}</span>
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <Badge variant={props.diag.cli_found ? "success" : "destructive"}>{props.diag.cli_found ? "CLI ready" : "CLI missing"}</Badge>
          <Badge variant={props.diag.acp_ready ? "success" : "warning"}>{props.diag.acp_ready ? "ACP ready" : "ACP missing"}</Badge>
        </div>
      </div>

      <div class="space-y-1.5 rounded-md border border-border/70 bg-background/80 p-2.5 text-[11px]">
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
        <div class="rounded-md border border-status-waiting/35 bg-status-waiting/10 px-2.5 py-2 text-[11px] text-status-waiting">
          <span class="font-medium">Hint: </span>
          <span class="break-all font-mono">{props.diag.install_hint}</span>
        </div>
      </Show>

      <Show when={props.diag.can_auto_install && !props.diag.adapter_installed}>
        <div class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/80 bg-muted/40 px-3 py-2">
          <span class="text-[11px] text-muted-foreground">The adapter can be installed with npm/bun.</span>
          <UiButton size="sm" disabled={installing()} onClick={() => void installAdapter()}>
            {installing() ? (
              <>
                <LeashLoader class="h-4 w-4" />
                Installing…
              </>
            ) : (
              "Install adapter"
            )}
          </UiButton>
        </div>
      </Show>

      <Show when={install()}>
        {(res) => (
          <div
            data-install-result={res().ok ? "ok" : "failed"}
            class={[
              "space-y-1.5 rounded-md border p-2.5 text-[11px]",
              res().ok ? "border-status-running/30 bg-status-running/10 text-status-running" : "border-status-error/30 bg-status-error/10 text-status-error",
            ].join(" ")}
          >
            <div class="flex items-center justify-between gap-2">
              <span class="font-medium">{res().ok ? "Adapter installed" : "Install failed"}</span>
              <span class="truncate font-mono text-[10px] opacity-80">{res().command}</span>
            </div>
            <Show when={res().error}>{(err) => <div class="text-status-error">{err()}</div>}</Show>
            <Show when={res().output.trim().length > 0}>
              <pre class="max-h-32 overflow-auto whitespace-pre-wrap rounded bg-background/80 p-2 font-mono text-[10px] text-muted-foreground">{res().output}</pre>
            </Show>
          </div>
        )}
      </Show>
    </div>
  );
}

function MuxCard(props: { mux: MultiplexerInfo; hostId?: string }) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const { slots } = useFeatures();
  const [attaching, setAttaching] = createSignal<string | null>(null);
  const embeddable = () => props.mux.available && props.mux.supports_embed_attach;

  async function attach(target?: string) {
    const hid = normalizeHostId(props.hostId);
    setAttaching(target ?? "");
    try {
      const term = await daemon.apiFor(hid).attachMultiplexer(props.mux.name, { target: target ?? null });
      daemon.update((d) => upsertTerminal(d, term, "start"), hid);
      slots.onTerminalCreated?.(term, hid);
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setAttaching(null);
    }
  }

  return (
    <div data-mux={props.mux.name} class="flex flex-col gap-3 rounded-lg border border-border/80 bg-muted/20 p-3 text-xs">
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
            {attaching() === "" ? (
              <>
                <LeashLoader class="h-4 w-4" />
                Attaching…
              </>
            ) : (
              "Attach"
            )}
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
                class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-background/80 px-2.5 py-2"
              >
                <div class="min-w-0 flex-1">
                  <div class="truncate font-mono text-xs font-medium text-foreground">{sess().label}</div>
                  <Show when={sess().detail}>{(d) => <div class="truncate text-[11px] text-muted-foreground">{d()}</div>}</Show>
                </div>
                <Show when={props.mux.supports_embed_attach}>
                  <UiButton size="sm" disabled={attaching() === sess().id} onClick={() => void attach(sess().id)}>
                    {attaching() === sess().id ? (
                      <>
                        <LeashLoader class="h-4 w-4" />
                        Attaching…
                      </>
                    ) : (
                      "Attach"
                    )}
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

/** Standalone diagnostics section (used by `AgentsMuxStatus`). */
export function AgentDiagnosticsSection(props: { hostId?: string } = {}) {
  const daemon = useDaemon();
  const { diagnostics, loading, refresh } = useAgentDiagnostics(() => props.hostId);

  return (
    <section data-settings-section="agent-status" class="space-y-4 py-6 first:pt-0 last:pb-0">
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 class="text-sm font-semibold tracking-tight text-foreground">Agent status</h3>
          <p class="mt-0.5 text-xs text-muted-foreground">CLI binaries, versions and ACP adapter readiness.</p>
        </div>
        <UiButton variant="outline" size="sm" disabled={loading()} onClick={() => void refresh()}>
          {loading() ? (
            <>
              <LeashLoader class="h-4 w-4" />
              Refreshing…
            </>
          ) : (
            "Refresh"
          )}
        </UiButton>
      </div>
      <Show
        when={!loading() || diagnostics().length > 0}
        fallback={
          <div role="status" class="flex items-center gap-2 rounded-lg border border-border bg-muted/20 p-4 text-xs text-muted-foreground">
            <LeashLoader class="h-7 w-7" />
            <span>Probing agent CLIs and ACP adapters…</span>
          </div>
        }
      >
        <div class="grid grid-cols-1 gap-3 xl:grid-cols-2">
          <For each={diagnostics()} keyed={(d) => d.agent}>
            {(diag) => (
              <AgentCard
                diag={diag()}
                hostId={props.hostId}
                onInstalled={async () => {
                  await refresh();
                  void daemon.refreshStatus(props.hostId);
                }}
              />
            )}
          </For>
        </div>
      </Show>
    </section>
  );
}

/** External multiplexers whose sessions can be attached as embedded terminals, for Settings › Runtime & Mux. */
export function MuxPowerupsSection(props: { hostId?: string } = {}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [muxes, setMuxes] = createSignal<MultiplexerInfo[]>([]);
  const [loading, setLoading] = createSignal(true);
  const currentHostId = () => normalizeHostId(props.hostId);

  async function refresh(targetHostId = currentHostId()) {
    setLoading(true);
    try {
      const list = await daemon.apiFor(targetHostId).listMultiplexers();
      if (currentHostId() !== targetHostId) return;
      setMuxes(list);
    } catch (err) {
      if (currentHostId() === targetHostId) toasts.error(message(err));
    } finally {
      if (currentHostId() === targetHostId) setLoading(false);
    }
  }
  createEffect(currentHostId, (hid) => {
    setMuxes([]);
    void refresh(hid);
  });

  return (
    <section data-settings-section="mux-powerups" class="space-y-4 py-6 first:pt-0 last:pb-0">
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 class="text-sm font-semibold tracking-tight text-foreground">Multiplexer power-ups</h3>
          <p class="mt-0.5 text-xs text-muted-foreground">Rex, Herdr, hc and tmux sessions, attached as embedded terminals.</p>
        </div>
        <UiButton variant="outline" size="sm" disabled={loading()} onClick={() => void refresh()}>
          {loading() ? (
            <>
              <LeashLoader class="h-4 w-4" />
              Refreshing…
            </>
          ) : (
            "Refresh"
          )}
        </UiButton>
      </div>
      <Show
        when={!loading() || muxes().length > 0}
        fallback={
          <div role="status" class="flex items-center gap-2 rounded-lg border border-border bg-muted/20 p-4 text-xs text-muted-foreground">
            <LeashLoader class="h-7 w-7" />
            <span>Scanning multiplexers…</span>
          </div>
        }
      >
        <div class="grid grid-cols-1 gap-3 xl:grid-cols-2">
          <For each={muxes()} keyed={(m) => m.name}>
            {(mux) => <MuxCard mux={mux()} hostId={props.hostId} />}
          </For>
        </div>
      </Show>
    </section>
  );
}

/**
 * Combined agent diagnostics and multiplexer power-ups panel. Kept exported for callers and tests
 * that render both together.
 */
export function AgentsMuxStatus(props: { hostId?: string } = {}) {
  return (
    <div class="divide-y divide-border/80">
      <AgentDiagnosticsSection hostId={props.hostId} />
      <MuxPowerupsSection hostId={props.hostId} />
    </div>
  );
}
