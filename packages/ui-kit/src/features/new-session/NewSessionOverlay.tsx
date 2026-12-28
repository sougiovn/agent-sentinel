import { AgentIcon } from "../../components/AgentIcon";
import { DirectoryPicker } from "../../components/DirectoryPicker";
import { HostBadge, HostPicker } from "../../components/HostSection";
import { LeashLoader } from "../../components/LeashLoader";
import { ModelEffortPicker } from "../../components/ModelEffortPicker";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { selectionHostId, useNavigation } from "../../app/navigation";
import { useToasts } from "../../app/toasts";
import { Overlay } from "../../components/Overlay";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import { isTerminalSummary } from "../../daemon/endpoints";
import { LOCAL_HOST_ID, normalizeHostId } from "../../daemon/hosts";
import type {
  AgentAvailability,
  AgentKind,
  SessionConfigChoice,
  SessionPreset,
  SessionSummary,
} from "../../daemon/generated/protocol";
import { upsertSession, upsertTerminal } from "../../daemon/state";
import { catalogFor, effortChoices, findChoice } from "../../lib/agent-catalog";
import { agentDisplayName, folderName, sortAgents } from "../../lib/format";
import { useFeatures } from "../context";
import { BotPicker, useCreateRoom } from "../rooms/CreateRoomOverlay";
import { ROOM_HOP_CHOICES } from "../rooms/RoomInfo";

export type CreateMode = "acp" | "room" | "pty_tui";

/** Matches `MAX_SESSION_PRESET_NAME` in `crates/core/src/config.rs`. */
const MAX_PRESET_NAME = 60;
/** Matches `MAX_SESSION_PRESETS` in `crates/core/src/config.rs`. */
const MAX_PRESETS = 24;

const DEFAULT_AGENTS: AgentAvailability[] = [
  { agent: "agy", command: "agy acp", available: true, acp_supported: true },
  { agent: "claude", command: "claude", available: true, acp_supported: true },
  { agent: "codex", command: "codex", available: true, acp_supported: true },
  { agent: "opencode", command: "opencode acp", available: true, acp_supported: true },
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

/** One quick-start card in the New Session dialog. */
const pillCls = (active: boolean) =>
  [
    "flex w-full cursor-pointer touch-manipulation items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left text-xs transition-colors pointer-coarse:py-3",
    active ? "border-primary bg-accent text-foreground" : "border-border bg-background text-muted-foreground hover:bg-muted",
  ].join(" ");

interface PresetValues {
  agent: AgentKind;
  model: string;
  effort: string;
  mode: string;
}

type StartChoice = { kind: "last" } | { kind: "preset"; id: string } | { kind: "custom" };

interface AgentDefaults {
  model: string;
  effort: string;
}

/** Config stores the agent's own choice as "default"; the create request leaves it out. */
function agentPref(value: string): string | undefined {
  const v = value.trim();
  return v && v.toLowerCase() !== "default" ? v : undefined;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Starts an ACP session, a PTY TUI agent or (where the app has rooms) a bot room. */
export function NewSessionOverlay() {
  const daemon = useDaemon();
  const toasts = useToasts();
  const nav = useNavigation();
  const { slots, newSession } = useFeatures();
  const createRoom = useCreateRoom();

  const [hostId, setHostId] = createSignal<string>(LOCAL_HOST_ID);
  const s = () => daemon.stateFor(hostId());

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
  const [presets, setPresets] = createSignal<SessionPreset[]>([]);
  const [startChoice, setStartChoice] = createSignal<StartChoice>({ kind: "custom" });
  // The inline "Save as preset" name field: null hides it.
  const [presetName, setPresetName] = createSignal<string | null>(null);
  const [presetBusy, setPresetBusy] = createSignal(false);
  // A config fetch that lands after the user picked an agent, model or effort must not overwrite it.
  let agentTouched = false;
  let modelTouched = false;
  let effortTouched = false;
  // Bumped by a preset save or delete so an older config fetch can't restore the old list.
  let presetsVersion = 0;

  const open = () => newSession.request() !== null;
  const projectId = () => newSession.request()?.projectId ?? null;
  const reopenProject = () => Boolean(newSession.request()?.reopenProject);
  const modes = createMemo(() => MODES.filter((m) => m.id !== "room" || slots.rooms));
  const agents = createMemo(() => {
    const list = s().status?.available_agents ?? [];
    // Only agents whose CLI and ACP adapter are ready; before the first status lands, fall back
    // to the built-in list so the form still works.
    return sortAgents(
      (list.length > 0 ? list : DEFAULT_AGENTS).filter((a) => a.available && a.acp_supported),
      (a) => a.agent,
    );
  });
  const canSubmit = () => !submitting() && (mode() === "room" || agents().length > 0);
  const quickCwds = createMemo(() => {
    const seen = new Set<string>();
    for (const repo of s().repoView?.repos ?? []) {
      seen.add(repo.path);
      for (const wt of repo.worktrees) if (!wt.main) seen.add(wt.path);
    }
    return [...seen];
  });
  const selectedCwd = (targetHostId = hostId()) => {
    const sel = nav.selection();
    if (!sel || selectionHostId(sel) !== targetHostId) return undefined;
    const state = daemon.stateFor(targetHostId);
    if (sel.kind === "session") return state.sessions.find((x) => x.id === sel.id)?.cwd;
    if (sel.kind === "room") return state.rooms.find((r) => r.id === sel.id)?.cwd;
    return undefined;
  };

  const readyAgents = createMemo(() => new Set(agents().map((a) => a.agent)));
  // Room bot sessions are saved as manual too; they are not a "last used" for the dialog.
  const roomSessionIds = createMemo(() => {
    const ids = new Set<string>();
    for (const room of s().rooms) for (const member of room.members) ids.add(member.session_id);
    return ids;
  });

  /** The last ACP session the user started by hand; PR, routine and bot sessions don't count. */
  const lastUsed = createMemo<PresetValues | null>(() => {
    const ready = readyAgents();
    const roomSessions = roomSessionIds();
    let latest: SessionSummary | null = null;
    for (const session of s().sessions) {
      if (!session.manual || session.runtime_kind !== "acp" || roomSessions.has(session.id) || !ready.has(session.agent))
        continue;
      if (!latest || session.created_at_ms > latest.created_at_ms) latest = session;
    }
    return latest
      ? { agent: latest.agent, model: latest.model ?? "", effort: latest.effort ?? "", mode: latest.mode ?? "" }
      : null;
  });
  const savedPresets = createMemo(() => presets().filter((p) => readyAgents().has(p.agent)));
  /** The saved preset that describes the last-used combination, if any; it replaces Last used. */
  const lastUsedPreset = createMemo(() => {
    const last = lastUsed();
    return last ? (savedPresets().find((p) => presetMatches(p, last)) ?? null) : null;
  });
  const lastUsedCard = createMemo(() => (lastUsedPreset() ? null : lastUsed()));
  const activePreset = createMemo(() => {
    const choice = startChoice();
    return choice.kind === "preset" ? (savedPresets().find((p) => p.id === choice.id) ?? null) : null;
  });
  const selectedLast = createMemo(() => startChoice().kind === "last" && lastUsedCard() !== null);
  const selectedPresetId = createMemo(() => activePreset()?.id ?? null);
  // The full agent/model/effort/mode form shows for Custom and whenever the chosen quick start is gone.
  const editingCustom = createMemo(() => {
    if (mode() !== "acp") return true;
    const choice = startChoice();
    if (choice.kind === "last") return lastUsed() === null;
    if (choice.kind === "preset") return activePreset() === null;
    return true;
  });
  const showStartPills = createMemo(
    () => mode() === "acp" && (lastUsedCard() !== null || savedPresets().length > 0),
  );

  function presetModelName(values: PresetValues): string {
    if (!values.model.trim()) return "Default";
    const catalog = catalogFor(s().agentCatalogs, values.agent);
    return findChoice(catalog.models, values.model)?.name ?? values.model;
  }
  function presetEffortName(values: PresetValues): string | null {
    if (!values.effort.trim()) return null;
    const catalog = catalogFor(s().agentCatalogs, values.agent);
    return findChoice(effortChoices(catalog, values.model), values.effort)?.name ?? values.effort;
  }
  function presetModeName(values: PresetValues): string | null {
    if (!values.mode.trim()) return null;
    const catalog = catalogFor(s().agentCatalogs, values.agent);
    return findChoice(catalog.modes, values.mode)?.name ?? values.mode;
  }
  function presetSummary(values: PresetValues): string {
    return [presetModelName(values), presetEffortName(values), presetModeName(values)].filter(Boolean).join(" · ");
  }
  function suggestedPresetName(): string {
    const values = { agent: agent(), model: model(), effort: effort(), mode: agentMode() };
    return [agentDisplayName(values.agent), presetModelName(values), presetModeName(values)]
      .filter(Boolean)
      .join(" · ")
      .slice(0, MAX_PRESET_NAME);
  }
  function valuesOfPreset(preset: SessionPreset): PresetValues {
    return { agent: preset.agent, model: preset.model, effort: preset.effort, mode: preset.mode };
  }
  /** Whether `preset` starts the same combination as a session recorded in `values`. A blank
   * preset field means the agent's configured or probed default, which the session records resolved. */
  function presetMatches(preset: SessionPreset, values: PresetValues): boolean {
    if (preset.agent !== values.agent) return false;
    const catalog = catalogFor(s().agentCatalogs, preset.agent);
    const defaults = agentDefaults()[preset.agent];
    const canonical = (choices: SessionConfigChoice[], value: string) => {
      if (!value) return "";
      return (findChoice(choices, value)?.value ?? value).trim().toLowerCase();
    };
    const presetModel = agentPref(preset.model) ?? agentPref(defaults?.model ?? "") ?? catalog.default_model ?? "";
    const sessionModel = agentPref(values.model) ?? "";
    if (canonical(catalog.models, presetModel) !== canonical(catalog.models, sessionModel)) return false;
    const effort = effortChoices(catalog, sessionModel || presetModel);
    const presetEffort = agentPref(preset.effort) ?? agentPref(defaults?.effort ?? "") ?? catalog.default_effort ?? "";
    const sessionEffort = agentPref(values.effort) ?? "";
    if (canonical(effort, presetEffort) !== canonical(effort, sessionEffort)) return false;
    const presetMode = agentPref(preset.mode) ?? catalog.default_mode ?? "";
    const sessionMode = agentPref(values.mode) ?? "";
    return canonical(catalog.modes, presetMode) === canonical(catalog.modes, sessionMode);
  }

  /** Applying a preset must survive the config fetch that fills the form's defaults. */
  function applyValues(values: PresetValues) {
    setAgent(values.agent);
    setModel(values.model);
    setEffort(values.effort);
    setAgentMode(values.mode);
    agentTouched = true;
    modelTouched = true;
    effortTouched = true;
  }

  function chooseLast() {
    const values = lastUsed();
    if (!values) return;
    applyValues(values);
    setStartChoice({ kind: "last" });
    setPresetName(null);
  }
  function choosePreset(preset: SessionPreset) {
    applyValues(valuesOfPreset(preset));
    setStartChoice({ kind: "preset", id: preset.id });
    setPresetName(null);
  }
  function chooseCustom() {
    setStartChoice({ kind: "custom" });
  }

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

  async function loadDefaults(targetHostId = hostId()) {
    try {
      const version = presetsVersion;
      const cfg = await daemon.apiFor(targetHostId).getConfig();
      if (hostId() !== targetHostId) return;
      const configured = cfg?.defaultAgent as AgentKind | undefined;
      if (configured && DEFAULT_AGENTS.some((a) => a.agent === configured)) setDefaultAgent(configured);
      const agentsCfg = (cfg?.agents ?? {}) as Partial<Record<AgentKind, Partial<AgentDefaults>>>;
      const defaults: Partial<Record<AgentKind, AgentDefaults>> = {};
      for (const key of Object.keys(agentsCfg) as AgentKind[]) {
        const entry = agentsCfg[key];
        if (entry) defaults[key] = { model: entry.model ?? "", effort: entry.effort ?? "" };
      }
      setAgentDefaults(defaults);
      if (version === presetsVersion) setPresets(cfg?.sessionPresets ?? []);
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

  function changeHost(next: string) {
    const hid = normalizeHostId(next);
    if (hid === hostId()) return;
    setHostId(hid);
    setBotIds([]);
    setAgentDefaults({});
    setPresets([]);
    presetsVersion += 1;
    agentTouched = false;
    modelTouched = false;
    effortTouched = false;
    setPresetName(null);
    const start = readyAgent(defaultAgent());
    setAgent(start);
    setModel("");
    setEffort("");
    setAgentMode("");
    setCwd(selectedCwd(hid) ?? quickCwds()[0] ?? "~");
    const last = lastUsed();
    if (mode() === "acp" && last) {
      applyValues(last);
      setStartChoice({ kind: "last" });
    } else {
      setStartChoice({ kind: "custom" });
    }
    void loadDefaults(hid);
  }

  // Each open starts from the request: its folder (or the open session's, or the first repo),
  // the last combination the user started by hand, and the agent's configured defaults.
  createEffect(newSession.request, (req) => {
    if (!req) return;
    const requestedHost = req.hostId
      ? normalizeHostId(req.hostId)
      : (() => {
          const sel = nav.selection();
          const selHost = sel ? selectionHostId(sel) : LOCAL_HOST_ID;
          return daemon.hostStore(selHost) ? selHost : LOCAL_HOST_ID;
        })();
    setHostId(requestedHost);
    setBotIds([]);
    setAgentDefaults({});
    setPresets([]);
    presetsVersion += 1;
    const start = readyAgent(defaultAgent());
    setCwd(req.cwd ?? selectedCwd(requestedHost) ?? quickCwds()[0] ?? "~");
    setMode(req.mode ?? (req.runtime === "pty_tui" ? "pty_tui" : "acp"));
    setAgent(start);
    setModel("");
    setEffort("");
    setAgentMode("");
    agentTouched = false;
    modelTouched = false;
    effortTouched = false;
    setPresetName(null);
    applyAgentDefaults(start);
    const last = lastUsed();
    const matched = lastUsedPreset();
    if (req.runtime !== "pty_tui" && matched) {
      applyValues(valuesOfPreset(matched));
      setStartChoice({ kind: "preset", id: matched.id });
    } else if (req.runtime !== "pty_tui" && last) {
      applyValues(last);
      setStartChoice({ kind: "last" });
    } else {
      setStartChoice({ kind: "custom" });
    }
    void loadDefaults(requestedHost);
  });

  // The session, room and config lists can land after the dialog opens; keep the last-used
  // selection in sync, switching to the saved preset when one matches so Last used isn't repeated.
  const lastUsedStart = createMemo(() => {
    const values = lastUsed();
    return values ? { values, preset: lastUsedPreset() } : null;
  });
  createEffect(lastUsedStart, (src) => {
    if (!src || startChoice().kind !== "last") return;
    if (src.preset) {
      applyValues(valuesOfPreset(src.preset));
      setStartChoice({ kind: "preset", id: src.preset.id });
    } else {
      applyValues(src.values);
    }
  });

  function reset() {
    setTitle("");
    setIsolateWorktree(false);
    setWorktreeBranch("");
    setBotIds([]);
  }

  /** Reads the daemon's config right before writing, so a preset never drops other settings. */
  async function savePreset() {
    const name = (presetName() ?? "").trim();
    if (!name) {
      toasts.error("Preset name is required");
      return;
    }
    if (presetBusy()) return;
    if (presets().length >= MAX_PRESETS) {
      toasts.error(`At most ${MAX_PRESETS} presets`);
      return;
    }
    if (presets().some((p) => p.name.trim().toLowerCase() === name.toLowerCase())) {
      toasts.error(`A preset named "${name}" already exists`);
      return;
    }
    setPresetBusy(true);
    // Pin the values being saved; a config fetch that lands now must not change them.
    agentTouched = true;
    modelTouched = true;
    effortTouched = true;
    const values = { agent: agent(), model: model(), effort: effort(), mode: agentMode() };
    const hid = hostId();
    try {
      const cfg = await daemon.apiFor(hid).getConfig();
      const preset: SessionPreset = {
        id: `preset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        name,
        ...values,
      };
      const next = [...(cfg.sessionPresets ?? []), preset];
      await daemon.apiFor(hid).putConfig({ ...cfg, sessionPresets: next });
      presetsVersion += 1;
      setPresets(next);
      setPresetName(null);
      setStartChoice({ kind: "preset", id: preset.id });
      toasts.push({ tone: "success", title: `Preset "${name}" saved` });
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setPresetBusy(false);
    }
  }

  async function removePreset(preset: SessionPreset) {
    if (presetBusy()) return;
    setPresetBusy(true);
    const hid = hostId();
    try {
      const cfg = await daemon.apiFor(hid).getConfig();
      const next = (cfg.sessionPresets ?? []).filter((p) => p.id !== preset.id);
      await daemon.apiFor(hid).putConfig({ ...cfg, sessionPresets: next });
      presetsVersion += 1;
      setPresets(next);
      const choice = startChoice();
      if (choice.kind === "preset" && choice.id === preset.id) setStartChoice({ kind: "custom" });
      toasts.push({ tone: "success", title: `Preset "${preset.name}" removed` });
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setPresetBusy(false);
    }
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
    const createdHandler = newSession.request()?.onCreated;
    const hid = hostId();
    try {
      if (mode() === "room") {
        const created = await createRoom(
          {
            title: title().trim() || undefined,
            cwd: dir,
            bot_ids: botIds(),
            concurrency_mode: "serial",
            max_bot_hops: maxHops(),
            project_id: projectId() ?? undefined,
            reopen_project: reopenProject() || undefined,
          },
          { navigate: !createdHandler, hostId: hid },
        );
        newSession.close();
        reset();
        createdHandler?.({ kind: "room", id: created.id, hostId: hid });
        return;
      }
      const acp = mode() === "acp";
      const created = await daemon.apiFor(hid).createSession({
        agent: agent(),
        cwd: dir,
        runtime_kind: acp ? "acp" : "pty_tui",
        mode: acp ? agentPref(agentMode()) : undefined,
        model: acp ? agentPref(model()) : undefined,
        effort: acp ? agentPref(effort()) : undefined,
        isolate_worktree: isolateWorktree() || undefined,
        worktree_branch: isolateWorktree() && worktreeBranch().trim() ? worktreeBranch().trim() : undefined,
        project_id: projectId() ?? undefined,
        reopen_project: reopenProject() || undefined,
      });
      newSession.close();
      reset();
      if (isTerminalSummary(created)) {
        daemon.update((d) => upsertTerminal(d, created, "start"), hid);
        slots.onTerminalCreated?.(created, hid);
        return;
      }
      // The daemon's session_created event follows; until then the response stands in for it.
      daemon.update((d) => {
        upsertSession(d, created, "start");
        d.timelines[created.id] ??= [];
        d.loadedSessions[created.id] = true;
      }, hid);
      if (createdHandler) {
        createdHandler({ kind: "session", id: created.id, hostId: hid });
        return;
      }
      nav.select({ kind: "session", id: created.id, hostId: hid }, { replace: nav.selection() !== null });
    } catch (err) {
      toasts.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  const submitLabel = () =>
    mode() === "room"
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
          {submitting() ? (
            <>
              <LeashLoader class="h-5 w-5" />
              Starting…
            </>
          ) : (
            submitLabel()
          )}
        </UiButton>
      }
    >
      <div data-new-session="" class="space-y-4 pb-3">
        <Show
          when={!projectId()}
          fallback={
            <Show when={daemon.hasRemotes()}>
              <div class="flex items-center gap-2 text-xs text-muted-foreground">
                <span>Host</span>
                <HostBadge hostId={hostId()} showLocal />
              </div>
            </Show>
          }
        >
          <HostPicker value={hostId()} onChange={changeHost} />
        </Show>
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

        <Show when={showStartPills()}>
          <div>
            <label class="mb-1.5 block text-xs font-medium text-muted-foreground">Start from</label>
            <div data-start-presets="" class="flex flex-col gap-1.5">
              <Show when={lastUsedCard()} keyed>
                {(values) => (
                  <button
                    type="button"
                    data-preset="last"
                    aria-pressed={selectedLast() ? "true" : "false"}
                    title={`${agentDisplayName(values.agent)} · ${presetSummary(values)}`}
                    onClick={chooseLast}
                    class={pillCls(selectedLast())}
                  >
                    <AgentIcon agent={values.agent} class="h-4 w-4" />
                    <span class="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                      <span class="max-w-full truncate text-xs font-semibold text-foreground">Last used</span>
                      <span class="max-w-full text-[11px] text-muted-foreground">{presetSummary(values)}</span>
                    </span>
                  </button>
                )}
              </Show>
              <For each={savedPresets()}>
                {(preset) => (
                  <div class="relative w-full">
                    <button
                      type="button"
                      data-preset={preset.id}
                      aria-pressed={selectedPresetId() === preset.id ? "true" : "false"}
                      title={`${agentDisplayName(preset.agent)} · ${presetSummary(preset)}`}
                      onClick={() => choosePreset(preset)}
                      class={[pillCls(selectedPresetId() === preset.id), selectedPresetId() === preset.id ? "pr-8" : ""].join(" ")}
                    >
                      <AgentIcon agent={preset.agent} class="h-4 w-4" />
                      <span class="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                        <span class="max-w-full truncate text-xs font-semibold text-foreground">{preset.name}</span>
                        <span class="max-w-full text-[11px] text-muted-foreground">{presetSummary(preset)}</span>
                      </span>
                    </button>
                    <Show when={selectedPresetId() === preset.id}>
                      <button
                        type="button"
                        title={`Remove preset "${preset.name}"`}
                        aria-label={`Remove preset ${preset.name}`}
                        disabled={presetBusy()}
                        onClick={() => void removePreset(preset)}
                        class="absolute right-2 top-1/2 flex h-6 w-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-background hover:text-foreground disabled:opacity-50"
                      >
                        <PhosphorIcon name="x" class="h-3 w-3" />
                      </button>
                    </Show>
                  </div>
                )}
              </For>
              <button
                type="button"
                data-preset="custom"
                aria-pressed={editingCustom() ? "true" : "false"}
                onClick={chooseCustom}
                class={pillCls(editingCustom())}
              >
                <PhosphorIcon name="wrench" class="h-4 w-4" />
                <span class="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                  <span class="max-w-full truncate text-xs font-semibold text-foreground">Custom</span>
                  <span class="max-w-full text-[11px] text-muted-foreground">agent, model, effort, mode</span>
                </span>
              </button>
            </div>
          </div>
        </Show>

        <Show when={mode() === "room" ? slots.rooms : null}>
          {(rooms) => (
            <div class="space-y-2.5">
              <div class="flex items-center justify-between gap-2">
                <label class="block text-xs font-medium text-muted-foreground">Select bots ({botIds().length} selected)</label>
                <UiButton variant="secondary" size="sm" onClick={() => rooms().openBotsManager(hostId())}>
                  + Manage bots
                </UiButton>
              </div>
              <Show
                when={s().bots.length > 0}
                fallback={
                  <div class="space-y-2 rounded-xl border border-border bg-background p-3.5 text-center">
                    <div class="text-xs text-muted-foreground">
                      Create bot personas first (or create an empty room and add bots later).
                    </div>
                    <UiButton variant="secondary" size="sm" onClick={() => rooms().openBotsManager(hostId())}>
                      + Create first bot
                    </UiButton>
                  </div>
                }
              >
                <BotPicker bots={s().bots} selected={botIds()} onChange={setBotIds} />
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

        <Show when={mode() !== "room" && (mode() !== "acp" || editingCustom())}>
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
                        setStartChoice({ kind: "custom" });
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
          <DirectoryPicker
            id="new-session-cwd"
            hostId={hostId()}
            value={cwd()}
            onChange={setCwd}
            quickPaths={quickCwds()}
            placeholder="/path/to/repo"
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
                class="h-5 w-5 shrink-0 rounded border-input accent-action"
              />
            </label>
            <Show when={isolateWorktree()}>
              <div>
                <label class="mb-1 block text-xs text-muted-foreground">Branch name (optional)</label>
                <input
                  type="text"
                  value={worktreeBranch()}
                  onInput={(e) => setWorktreeBranch(e.currentTarget.value)}
                  placeholder="leash/<auto>"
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
          <Show when={mode() === "acp" && editingCustom()}>
            <ModelEffortPicker
              id="new-session"
              hostId={hostId()}
              bare
              agent={agent()}
              model={model()}
              effort={effort()}
              onModel={(v) => {
                setStartChoice({ kind: "custom" });
                modelTouched = true;
                setModel(v);
              }}
              onEffort={(v) => {
                setStartChoice({ kind: "custom" });
                effortTouched = true;
                setEffort(v);
              }}
              mode={agentMode()}
              onMode={(v) => {
                setStartChoice({ kind: "custom" });
                setAgentMode(v);
              }}
            />
          </Show>
        </div>

        <Show when={mode() === "acp" && editingCustom()}>
          <Show
            when={presetName() !== null}
            fallback={
              <div class="flex justify-end">
                <UiButton
                  variant="outline"
                  size="sm"
                  disabled={presets().length >= MAX_PRESETS}
                  title={presets().length >= MAX_PRESETS ? `At most ${MAX_PRESETS} presets` : undefined}
                  onClick={() => setPresetName(suggestedPresetName())}
                >
                  <PhosphorIcon name="plus" class="h-3.5 w-3.5" /> Save as preset
                </UiButton>
              </div>
            }
          >
            <div class="flex flex-col gap-2 rounded-xl border border-border bg-background p-3 sm:flex-row sm:items-center">
              <input
                type="text"
                value={presetName() ?? ""}
                onInput={(e) => setPresetName(e.currentTarget.value)}
                maxlength={MAX_PRESET_NAME}
                placeholder="Preset name"
                aria-label="Preset name"
                class={INPUT_CLS}
              />
              <div class="flex shrink-0 gap-1.5">
                <UiButton size="sm" disabled={presetBusy() || !presetName()?.trim()} onClick={() => void savePreset()}>
                  {presetBusy() ? (
                    <>
                      <LeashLoader class="h-4 w-4" />
                      Saving…
                    </>
                  ) : (
                    "Save preset"
                  )}
                </UiButton>
                <UiButton variant="ghost" size="sm" onClick={() => setPresetName(null)}>
                  Cancel
                </UiButton>
              </div>
            </div>
          </Show>
        </Show>
      </div>
    </Overlay>
  );
}
