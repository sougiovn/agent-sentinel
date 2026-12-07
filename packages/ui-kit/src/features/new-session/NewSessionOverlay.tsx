import { AgentIcon } from "../../components/AgentIcon";
import { ModelEffortPicker } from "../../components/ModelEffortPicker";
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { useNavigation } from "../../app/navigation";
import { useToasts } from "../../app/toasts";
import { Overlay } from "../../components/Overlay";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import { isTerminalSummary } from "../../daemon/endpoints";
import type { AgentAvailability, AgentKind } from "../../daemon/generated/protocol";
import { upsertSession, upsertTerminal } from "../../daemon/state";
import { agentDisplayName, folderName } from "../../lib/format";
import { useFeatures } from "../context";
import { BotPicker, useCreateRoom } from "../rooms/CreateRoomOverlay";
import { ROOM_HOP_CHOICES } from "../rooms/RoomInfo";

export type CreateMode = "acp" | "room" | "pty_tui";

const DEFAULT_AGENTS: AgentAvailability[] = [
  { agent: "agy", command: "agy acp", available: true, acp_supported: true },
  { agent: "opencode", command: "opencode acp", available: true, acp_supported: true },
  { agent: "codex", command: "codex", available: true, acp_supported: true },
  { agent: "claude", command: "claude", available: true, acp_supported: true },
];

const MODES: Array<{ id: CreateMode; label: string; desc: string }> = [
  { id: "acp", label: "1:1 Chat", desc: "Single ACP agent" },
  { id: "room", label: "Bot Room", desc: "Multi-bot @tags" },
  { id: "pty_tui", label: "PTY TUI", desc: "Ghostty shell" },
];


const choiceCls = (active: boolean) =>
  [
    "cursor-pointer touch-manipulation rounded-xl border text-left transition-colors",
    active ? "border-primary bg-accent text-foreground" : "border-border bg-background text-muted-foreground hover:bg-muted",
  ].join(" ");

interface AgentDefaults {
  model: string;
  effort: string;
}

/** Config stores the agent's own choice as "default"; the create request leaves it out. */
function agentPref(value: string): string | undefined {
  const v = value.trim();
  return v && v.toLowerCase() !== "default" ? v : undefined;
}

/** Starts an ACP session, a PTY TUI agent or (where the app has rooms) a bot room. */
export function NewSessionOverlay() {
  const daemon = useDaemon();
  const toasts = useToasts();
  const nav = useNavigation();
  const { slots, newSession } = useFeatures();
  const createRoom = useCreateRoom();
  const s = daemon.state;

  const [mode, setMode] = createSignal<CreateMode>("acp");
  const [agent, setAgent] = createSignal<AgentKind>("claude");
  const [agentMode, setAgentMode] = createSignal("");
  const [cwd, setCwd] = createSignal("");
  const [title, setTitle] = createSignal("");
  const [model, setModel] = createSignal("");
  const [effort, setEffort] = createSignal("");
  const [isolateWorktree, setIsolateWorktree] = createSignal(false);
  const [worktreeBranch, setWorktreeBranch] = createSignal("");
  const [botIds, setBotIds] = createSignal<string[]>([]);
  const [maxHops, setMaxHops] = createSignal(6);
  const [submitting, setSubmitting] = createSignal(false);
  const [agentDefaults, setAgentDefaults] = createSignal<Partial<Record<AgentKind, AgentDefaults>>>({});
  const [defaultAgent, setDefaultAgent] = createSignal<AgentKind>("claude");
  // A config fetch that lands after the user picked an agent, model or effort must not overwrite it.
  let agentTouched = false;
  let modelTouched = false;
  let effortTouched = false;

  const open = () => newSession.request() !== null;
  const modes = createMemo(() => MODES.filter((m) => m.id !== "room" || slots.rooms));
  const agents = createMemo(() => {
    const list = s.status?.available_agents ?? [];
    // Only agents whose CLI and ACP adapter are ready; before the first status lands, fall back
    // to the built-in list so the form still works.
    return (list.length > 0 ? list : DEFAULT_AGENTS).filter((a) => a.available && a.acp_supported);
  });
  const canSubmit = () => !submitting() && (mode() === "room" || agents().length > 0);
  const quickCwds = createMemo(() => {
    const seen = new Set<string>();
    for (const repo of s.repoView?.repos ?? []) {
      seen.add(repo.path);
      for (const wt of repo.worktrees) if (!wt.main) seen.add(wt.path);
    }
    return [...seen];
  });
  const selectedCwd = () => {
    const sel = nav.selection();
    if (sel?.kind === "session") return s.sessions.find((x) => x.id === sel.id)?.cwd;
    if (sel?.kind === "room") return s.rooms.find((r) => r.id === sel.id)?.cwd;
    return undefined;
  };

  function applyAgentDefaults(agentKind: AgentKind) {
    setModel(agentDefaults()[agentKind]?.model ?? "");
    setEffort(agentDefaults()[agentKind]?.effort ?? "");
  }

  /** `preferred`, unless it isn't ready; then the first ready agent (or `preferred` if none are). */
  function readyAgent(preferred: AgentKind): AgentKind {
    const list = agents();
    return list.some((a) => a.agent === preferred) ? preferred : (list[0]?.agent ?? preferred);
  }

  // Keep the picked agent valid as readiness changes (for example when the first status lands).
  const fallbackAgent = createMemo<{ agent: AgentKind; model: string; effort: string } | null>(() => {
    const list = agents();
    if (list.length === 0 || list.some((a) => a.agent === agent())) return null;
    const next = list[0]!.agent;
    return { agent: next, model: agentDefaults()[next]?.model ?? "", effort: agentDefaults()[next]?.effort ?? "" };
  });
  createEffect(fallbackAgent, (fallback) => {
    if (!fallback) return;
    setAgent(fallback.agent);
    setModel(fallback.model);
    setEffort(fallback.effort);
    setAgentMode("");
    modelTouched = false;
    effortTouched = false;
  });

  async function loadDefaults() {
    try {
      const cfg = await daemon.api.getConfig();
      const configured = cfg?.defaultAgent as AgentKind | undefined;
      if (configured && DEFAULT_AGENTS.some((a) => a.agent === configured)) setDefaultAgent(configured);
      const agentsCfg = (cfg?.agents ?? {}) as Partial<Record<AgentKind, Partial<AgentDefaults>>>;
      const defaults: Partial<Record<AgentKind, AgentDefaults>> = {};
      for (const key of Object.keys(agentsCfg) as AgentKind[]) {
        const entry = agentsCfg[key];
        if (entry) defaults[key] = { model: entry.model ?? "", effort: entry.effort ?? "" };
      }
      setAgentDefaults(defaults);
      if (!open()) return;
      // The fetch can finish after the user changed the form; leave their choices alone.
      const untouched = !agentTouched && !modelTouched && !effortTouched;
      const current = untouched ? readyAgent(configured ?? defaultAgent()) : agent();
      if (current !== agent()) {
        setAgent(current);
        setAgentMode("");
      }
      if (!modelTouched) setModel(defaults[current]?.model ?? "");
      if (!effortTouched) setEffort(defaults[current]?.effort ?? "");
    } catch {
      // Defaults are a convenience; the form works without them.
    }
  }

  // Each open starts from the request: its folder (or the open session's, or the first repo),
  // and the agent's configured model and effort defaults.
  createEffect(newSession.request, (req) => {
    if (!req) return;
    const start = readyAgent(defaultAgent());
    setCwd(req.cwd ?? selectedCwd() ?? quickCwds()[0] ?? "~");
    setMode(req.runtime === "pty_tui" ? "pty_tui" : "acp");
    setAgent(start);
    setModel("");
    setEffort("");
    setAgentMode("");
    agentTouched = false;
    modelTouched = false;
    effortTouched = false;
    applyAgentDefaults(start);
    void loadDefaults();
  });

  function reset() {
    setTitle("");
    setIsolateWorktree(false);
    setWorktreeBranch("");
    setBotIds([]);
  }

  async function submit() {
    const dir = cwd().trim();
    if (!dir) {
      toasts.error("Working directory is required");
      return;
    }
    if (mode() !== "room" && agents().length === 0) {
      toasts.error("No agents are ready. Install or configure one in Settings › Agents & Mux.");
      return;
    }
    setSubmitting(true);
    try {
      if (mode() === "room") {
        await createRoom({
          title: title().trim() || undefined,
          cwd: dir,
          bot_ids: botIds(),
          concurrency_mode: "serial",
          max_bot_hops: maxHops(),
        });
        newSession.close();
        reset();
        return;
      }
      const acp = mode() === "acp";
      const created = await daemon.api.createSession({
        agent: agent(),
        cwd: dir,
        runtime_kind: acp ? "acp" : "pty_tui",
        mode: acp ? agentPref(agentMode()) : undefined,
        model: acp ? agentPref(model()) : undefined,
        effort: acp ? agentPref(effort()) : undefined,
        isolate_worktree: isolateWorktree() || undefined,
        worktree_branch: isolateWorktree() && worktreeBranch().trim() ? worktreeBranch().trim() : undefined,
      });
      newSession.close();
      reset();
      if (isTerminalSummary(created)) {
        daemon.update((d) => upsertTerminal(d, created, "start"));
        slots.onTerminalCreated?.(created);
        return;
      }
      // The daemon's session_created event follows; until then the response stands in for it.
      daemon.update((d) => {
        upsertSession(d, created, "start");
        d.timelines[created.id] ??= [];
        d.loadedSessions[created.id] = true;
      });
      nav.select({ kind: "session", id: created.id }, { replace: nav.selection() !== null });
    } catch (err) {
      toasts.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  const submitLabel = () =>
    submitting()
      ? "Starting…"
      : mode() === "room"
        ? "Create bot room"
        : mode() === "pty_tui"
          ? "Launch PTY terminal"
          : "Start ACP session";

  return (
    <Overlay
      open={open()}
      onOpenChange={(o) => {
        if (!o) newSession.close();
      }}
      title={mode() === "room" ? "New bot room" : "New session"}
      description={slots.rooms ? "Start a 1:1 ACP chat, a multi-bot room, or a PTY TUI agent." : "Start a 1:1 ACP chat or a PTY TUI agent."}
      size="lg"
      tall
      footer={
        <UiButton size="lg" class="w-full lg:w-auto" disabled={!canSubmit()} onClick={() => void submit()}>
          {submitLabel()}
        </UiButton>
      }
    >
      <div data-new-session="" class="space-y-4 pb-3">
        <div>
          <label class="mb-1.5 block text-xs font-medium text-muted-foreground">Mode</label>
          <div class="grid gap-1.5" style={{ "grid-template-columns": `repeat(${modes().length}, minmax(0, 1fr))` }}>
            <For each={modes()}>
              {(m) => (
                <button
                  type="button"
                  data-create-mode={m.id}
                  aria-pressed={mode() === m.id ? "true" : "false"}
                  onClick={() => setMode(m.id)}
                  class={["flex flex-col p-2.5", choiceCls(mode() === m.id)].join(" ")}
                >
                  <span class="text-xs font-semibold text-foreground">{m.label}</span>
                  <span class="mt-0.5 text-[10px] text-muted-foreground">{m.desc}</span>
                </button>
              )}
            </For>
          </div>
        </div>

        <Show when={mode() === "room" ? slots.rooms : null}>
          {(rooms) => (
            <div class="space-y-2.5">
              <div class="flex items-center justify-between gap-2">
                <label class="block text-xs font-medium text-muted-foreground">Select bots ({botIds().length} selected)</label>
                <UiButton variant="secondary" size="sm" onClick={() => rooms().openBotsManager()}>
                  + Manage bots
                </UiButton>
              </div>
              <Show
                when={s.bots.length > 0}
                fallback={
                  <div class="space-y-2 rounded-xl border border-border bg-background p-3.5 text-center">
                    <div class="text-xs text-muted-foreground">
                      Create bot personas first (or create an empty room and add bots later).
                    </div>
                    <UiButton variant="secondary" size="sm" onClick={() => rooms().openBotsManager()}>
                      + Create first bot
                    </UiButton>
                  </div>
                }
              >
                <BotPicker bots={s.bots} selected={botIds()} onChange={setBotIds} />
              </Show>
              <div class="flex items-center justify-between gap-2 rounded-xl border border-border bg-background px-3 py-2">
                <div class="text-xs">
                  <div class="font-medium text-foreground">Max bot-to-bot hops</div>
                  <div class="text-[10px] text-muted-foreground">Pauses automatic bot handoffs after N turns</div>
                </div>
                <div class="flex items-center gap-1">
                  <For each={ROOM_HOP_CHOICES}>
                    {(n) => (
                      <button
                        type="button"
                        onClick={() => setMaxHops(n)}
                        class={[
                          "cursor-pointer touch-manipulation rounded-lg border px-2 py-1 font-mono text-[11px] font-semibold",
                          maxHops() === n ? "border-primary bg-accent text-foreground" : "border-border bg-card text-muted-foreground",
                        ].join(" ")}
                      >
                        {n}
                      </button>
                    )}
                  </For>
                </div>
              </div>
            </div>
          )}
        </Show>

        <Show when={mode() !== "room"}>
          <div>
            <label class="mb-1.5 block text-xs font-medium text-muted-foreground">Agent</label>
            <Show
              when={agents().length > 0}
              fallback={
                <div class="rounded-xl border border-dashed border-border bg-background/60 p-3.5 text-xs text-muted-foreground">
                  No agents are ready. Install or configure one in Settings › Agents & Mux.
                </div>
              }
            >
              <div class="grid grid-cols-2 gap-2">
                <For each={agents()} keyed={(a) => a.agent}>
                  {(info) => (
                    <button
                      type="button"
                      data-agent={info().agent}
                      aria-pressed={agent() === info().agent ? "true" : "false"}
                      onClick={() => {
                        if (agent() === info().agent) return;
                        agentTouched = true;
                        setAgent(info().agent);
                        // Models and levels differ per agent; start from its configured defaults.
                        modelTouched = false;
                        effortTouched = false;
                        applyAgentDefaults(info().agent);
                        setAgentMode("");
                      }}
                      class={["flex flex-col gap-1 p-3", choiceCls(agent() === info().agent)].join(" ")}
                    >
                      <div class="flex items-center justify-between gap-1.5">
                        <span class="flex min-w-0 items-center gap-2">
                          <AgentIcon agent={info().agent} class="h-5 w-5" />
                          <span class="truncate text-sm font-semibold text-foreground">{agentDisplayName(info().agent)}</span>
                        </span>
                        <Badge variant="success">ready</Badge>
                      </div>
                      <span class="truncate font-mono text-[11px] text-muted-foreground">{info().command}</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </Show>


        <div>
          <label class="mb-1.5 block text-xs font-medium text-muted-foreground" for="new-session-cwd">
            Working directory
          </label>
          <Show when={quickCwds().length > 0}>
            <div class="no-scrollbar mb-2 flex gap-1.5 overflow-x-auto pb-0.5">
              <For each={quickCwds()}>
                {(path) => (
                  <button
                    type="button"
                    title={path}
                    onClick={() => setCwd(path)}
                    class={[
                      "shrink-0 cursor-pointer rounded-full border px-3 py-1 font-mono text-xs transition-colors",
                      cwd() === path ? "border-primary bg-accent text-foreground" : "border-border bg-background text-muted-foreground",
                    ].join(" ")}
                  >
                    {folderName(path)}
                  </button>
                )}
              </For>
            </div>
          </Show>
          <input
            id="new-session-cwd"
            type="text"
            value={cwd()}
            onInput={(e) => setCwd(e.currentTarget.value)}
            placeholder="/path/to/repo"
            autocapitalize="off"
            autocorrect="off"
            spellcheck={false}
            class={`${INPUT_CLS} font-mono`}
          />
        </div>

        <Show when={mode() !== "room"}>
          <div class="space-y-2.5 rounded-xl border border-border bg-background/70 p-3">
            <label class="flex cursor-pointer items-center justify-between gap-3">
              <div class="min-w-0">
                <div class="text-sm font-medium text-foreground pointer-fine:text-xs">Isolate git worktree</div>
                <div class="text-[11px] text-muted-foreground">Create a dedicated branch & checkout for this agent</div>
              </div>
              <input
                type="checkbox"
                checked={isolateWorktree()}
                onChange={(e) => setIsolateWorktree(e.currentTarget.checked)}
                class="h-5 w-5 shrink-0 rounded border-input accent-emerald-500"
              />
            </label>
            <Show when={isolateWorktree()}>
              <div>
                <label class="mb-1 block text-xs text-muted-foreground">Branch name (optional)</label>
                <input
                  type="text"
                  value={worktreeBranch()}
                  onInput={(e) => setWorktreeBranch(e.currentTarget.value)}
                  placeholder="sentinel/<auto>"
                  autocapitalize="off"
                  autocorrect="off"
                  spellcheck={false}
                  class={`${INPUT_CLS} font-mono`}
                />
              </div>
            </Show>
          </div>
        </Show>

        <div class="grid gap-3 sm:grid-cols-2">
          {/* A session takes the name its agent gives it after the first prompt; only a room is named here. */}
          <Show when={mode() === "room"}>
            <div class="sm:col-span-2">
              <label class="mb-1.5 block text-xs font-medium text-muted-foreground">Title (optional)</label>
              <input
                type="text"
                value={title()}
                onInput={(e) => setTitle(e.currentTarget.value)}
                placeholder="e.g. Auth refactor room"
                class={INPUT_CLS}
              />
            </div>
          </Show>
          <Show when={mode() === "acp"}>
            <ModelEffortPicker
              id="new-session"
              bare
              agent={agent()}
              model={model()}
              effort={effort()}
              onModel={(v) => {
                modelTouched = true;
                setModel(v);
              }}
              onEffort={(v) => {
                effortTouched = true;
                setEffort(v);
              }}
              mode={agentMode()}
              onMode={setAgentMode}
            />
          </Show>
        </div>
      </div>
    </Overlay>
  );
}
