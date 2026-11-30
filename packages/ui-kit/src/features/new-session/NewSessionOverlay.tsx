import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { useNavigation } from "../../app/navigation";
import { useToasts } from "../../app/toasts";
import { Overlay } from "../../components/Overlay";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import { isTerminalSummary } from "../../daemon/endpoints";
import type { AgentAvailability, AgentKind, PermissionMode } from "../../daemon/generated/protocol";
import { upsertRoom, upsertSession, upsertTerminal } from "../../daemon/state";
import { agentDisplayName, agentShortName, folderName } from "../../lib/format";
import { botColorStyle } from "../../lib/mentions";
import { useFeatures } from "../context";

export type CreateMode = "acp" | "room" | "pty_tui";

const DEFAULT_AGENTS: AgentAvailability[] = [
  { agent: "agy", command: "agy acp", available: true, acp_supported: true },
  { agent: "opencode", command: "opencode acp", available: true, acp_supported: true },
  { agent: "codex", command: "codex", available: true, acp_supported: true },
  { agent: "claude", command: "claude", available: true, acp_supported: true },
];

const PERMISSION_MODES: Array<{ value: PermissionMode; label: string; desc: string }> = [
  { value: "ask", label: "Ask", desc: "Approve tools" },
  { value: "auto_edit", label: "Auto-Edit", desc: "Auto file edits" },
  { value: "auto_all", label: "Auto-All", desc: "Auto all tools" },
];

const MODES: Array<{ id: CreateMode; label: string; desc: string }> = [
  { id: "acp", label: "1:1 Chat", desc: "Single ACP agent" },
  { id: "room", label: "Bot Room", desc: "Multi-bot @tags" },
  { id: "pty_tui", label: "PTY TUI", desc: "Ghostty shell" },
];

const HOPS = [3, 6, 10, 15];

const choiceCls = (active: boolean) =>
  [
    "cursor-pointer touch-manipulation rounded-xl border text-left transition-colors",
    active ? "border-primary bg-accent text-foreground" : "border-border bg-background text-muted-foreground hover:bg-muted",
  ].join(" ");

/** Starts an ACP session, a PTY TUI agent or (where the app has rooms) a bot room. */
export function NewSessionOverlay() {
  const daemon = useDaemon();
  const toasts = useToasts();
  const nav = useNavigation();
  const { slots, newSession } = useFeatures();
  const s = daemon.state;

  const [mode, setMode] = createSignal<CreateMode>("acp");
  const [agent, setAgent] = createSignal<AgentKind>("claude");
  const [permissionMode, setPermissionMode] = createSignal<PermissionMode>("ask");
  const [cwd, setCwd] = createSignal("");
  const [title, setTitle] = createSignal("");
  const [model, setModel] = createSignal("");
  const [effort, setEffort] = createSignal("");
  const [isolateWorktree, setIsolateWorktree] = createSignal(false);
  const [worktreeBranch, setWorktreeBranch] = createSignal("");
  const [botIds, setBotIds] = createSignal<string[]>([]);
  const [maxHops, setMaxHops] = createSignal(6);
  const [submitting, setSubmitting] = createSignal(false);

  const open = () => newSession.request() !== null;
  const modes = createMemo(() => MODES.filter((m) => m.id !== "room" || slots.rooms));
  const agents = createMemo(() => {
    const list = s.status?.available_agents ?? [];
    return list.length > 0 ? list : DEFAULT_AGENTS;
  });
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

  // Each open starts from the request: its folder (or the open session's, or the first repo).
  createEffect(newSession.request, (req) => {
    if (!req) return;
    setCwd(req.cwd ?? selectedCwd() ?? quickCwds()[0] ?? "~");
    setMode(req.runtime === "pty_tui" ? "pty_tui" : "acp");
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
    setSubmitting(true);
    try {
      if (mode() === "room") {
        const room = await daemon.api.createRoom({
          title: title().trim() || undefined,
          cwd: dir,
          bot_ids: botIds(),
          concurrency_mode: "serial",
          max_bot_hops: maxHops(),
        });
        daemon.update((d) => {
          upsertRoom(d, room);
          d.roomDetails[room.id] = { room, messages: [], approvals: [] };
        });
        newSession.close();
        reset();
        nav.select({ kind: "room", id: room.id }, { replace: nav.selection() !== null });
        return;
      }
      const acp = mode() === "acp";
      const created = await daemon.api.createSession({
        agent: agent(),
        cwd: dir,
        title: title().trim() || undefined,
        runtime_kind: acp ? "acp" : "pty_tui",
        permission_mode: permissionMode(),
        model: acp ? model().trim() || undefined : undefined,
        effort: acp ? effort().trim() || undefined : undefined,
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
        <UiButton size="lg" class="w-full lg:w-auto" disabled={submitting()} onClick={() => void submit()}>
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
                <div class="scroll-touch max-h-48 space-y-1.5 overflow-y-auto">
                  <For each={s.bots} keyed={(b) => b.id}>
                    {(bot) => {
                      const selected = () => botIds().includes(bot().id);
                      const style = () => botColorStyle(bot().color);
                      return (
                        <button
                          type="button"
                          onClick={() =>
                            setBotIds((prev) => (prev.includes(bot().id) ? prev.filter((id) => id !== bot().id) : [...prev, bot().id]))
                          }
                          class={[
                            "flex w-full cursor-pointer touch-manipulation items-center justify-between gap-2.5 rounded-xl border px-3 py-2 text-left transition-colors",
                            selected() ? "border-emerald-500/50 bg-emerald-500/10" : "border-border bg-background",
                          ].join(" ")}
                        >
                          <div class="flex min-w-0 items-center gap-2">
                            <span class={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border text-sm ${style().badge}`}>
                              {bot().avatar}
                            </span>
                            <div class="min-w-0">
                              <div class="flex items-center gap-1.5 text-xs">
                                <span class="truncate font-semibold text-foreground">{bot().name}</span>
                                <span class={`font-mono ${style().text}`}>@{bot().slug}</span>
                              </div>
                              <div class="truncate text-[11px] text-muted-foreground">{bot().role || agentShortName(bot().agent)}</div>
                            </div>
                          </div>
                          <span class="shrink-0 text-xs font-bold text-emerald-400">{selected() ? "✓" : "+"}</span>
                        </button>
                      );
                    }}
                  </For>
                </div>
              </Show>
              <div class="flex items-center justify-between gap-2 rounded-xl border border-border bg-background px-3 py-2">
                <div class="text-xs">
                  <div class="font-medium text-foreground">Max bot-to-bot hops</div>
                  <div class="text-[10px] text-muted-foreground">Pauses automatic bot handoffs after N turns</div>
                </div>
                <div class="flex items-center gap-1">
                  <For each={HOPS}>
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
            <div class="grid grid-cols-2 gap-2">
              <For each={agents()} keyed={(a) => a.agent}>
                {(info) => (
                  <button
                    type="button"
                    data-agent={info().agent}
                    aria-pressed={agent() === info().agent ? "true" : "false"}
                    onClick={() => setAgent(info().agent)}
                    class={["flex flex-col gap-1 p-3", choiceCls(agent() === info().agent), info().available ? "" : "opacity-55"].join(" ")}
                  >
                    <div class="flex items-center justify-between gap-1.5">
                      <span class="truncate text-sm font-semibold text-foreground">{agentDisplayName(info().agent)}</span>
                      <Badge variant={info().available ? "success" : "secondary"}>{info().available ? "ready" : "off"}</Badge>
                    </div>
                    <span class="truncate font-mono text-[11px] text-muted-foreground">{info().command}</span>
                  </button>
                )}
              </For>
            </div>
          </div>
        </Show>

        <Show when={mode() === "acp"}>
          <div>
            <label class="mb-1.5 block text-xs font-medium text-muted-foreground">Permission mode</label>
            <div class="grid grid-cols-3 gap-1.5">
              <For each={PERMISSION_MODES}>
                {(pm) => (
                  <button
                    type="button"
                    aria-pressed={permissionMode() === pm.value ? "true" : "false"}
                    onClick={() => setPermissionMode(pm.value)}
                    class={["flex flex-col px-2.5 py-2", choiceCls(permissionMode() === pm.value)].join(" ")}
                  >
                    <span class="text-xs font-semibold text-foreground">{pm.label}</span>
                    <span class="text-[10px] text-muted-foreground">{pm.desc}</span>
                  </button>
                )}
              </For>
            </div>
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
          <div class="sm:col-span-2">
            <label class="mb-1.5 block text-xs font-medium text-muted-foreground">Title (optional)</label>
            <input
              type="text"
              value={title()}
              onInput={(e) => setTitle(e.currentTarget.value)}
              placeholder={mode() === "room" ? "e.g. Auth refactor room" : "e.g. Review PR comments"}
              class={INPUT_CLS}
            />
          </div>
          <Show when={mode() === "acp"}>
            <div>
              <label class="mb-1.5 block text-xs font-medium text-muted-foreground">Model (optional)</label>
              <input
                type="text"
                value={model()}
                onInput={(e) => setModel(e.currentTarget.value)}
                placeholder="default"
                autocapitalize="off"
                autocorrect="off"
                spellcheck={false}
                class={`${INPUT_CLS} font-mono`}
              />
            </div>
            <div>
              <label class="mb-1.5 block text-xs font-medium text-muted-foreground">Effort (optional)</label>
              <input
                type="text"
                value={effort()}
                onInput={(e) => setEffort(e.currentTarget.value)}
                placeholder="default"
                autocapitalize="off"
                autocorrect="off"
                spellcheck={false}
                class={`${INPUT_CLS} font-mono`}
              />
            </div>
          </Show>
        </div>
      </div>
    </Overlay>
  );
}
