import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { isTerminalSummary } from "@sentinel/ui-kit/daemon";
import { api } from "../lib/api";
import { agentDisplayName, agentShortName, botColorStyle, folderName } from "@sentinel/ui-kit/lib";
import type {
  AgentAvailability,
  AgentKind,
  BotProfile,
  PermissionMode,
  RepoView,
  RoomSummary,
  RuntimeKind,
  SessionSummary,
  TerminalSummary,
} from "@sentinel/ui-kit/daemon";
import { Badge, BottomSheet, INPUT_CLS, UiButton } from "./ui/primitives";

type CreateMode = "acp" | "room" | "pty_tui";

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

export function NewSessionSheet(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  availableAgents: AgentAvailability[];
  bots: BotProfile[];
  repoView: RepoView | null;
  initialCwd?: string;
  initialRuntime?: RuntimeKind;
  onCreatedSession: (session: SessionSummary) => void;
  onCreatedRoom: (room: RoomSummary) => void;
  onCreatedTerminal: (terminal: TerminalSummary) => void;
  onOpenBotsManager: () => void;
  onError: (msg: string) => void;
}) {
  const [agent, setAgent] = createSignal<AgentKind>("claude");
  const [createMode, setCreateMode] = createSignal<CreateMode>("acp");
  const [selectedBotIds, setSelectedBotIds] = createSignal<string[]>([]);
  const [maxBotHops, setMaxBotHops] = createSignal(6);
  const [permissionMode, setPermissionMode] = createSignal<PermissionMode>("ask");
  const [cwd, setCwd] = createSignal("");
  const [title, setTitle] = createSignal("");
  const [isolateWorktree, setIsolateWorktree] = createSignal(false);
  const [worktreeBranch, setWorktreeBranch] = createSignal("");
  const [submitting, setSubmitting] = createSignal(false);

  const agentsList = createMemo(() =>
    props.availableAgents.length > 0 ? props.availableAgents : DEFAULT_AGENTS,
  );

  const quickCwds = createMemo(() => {
    const paths: string[] = [];
    const seen = new Set<string>();
    const repos = props.repoView?.repos ?? [];
    for (const r of repos) {
      if (!seen.has(r.path)) {
        seen.add(r.path);
        paths.push(r.path);
      }
      for (const wt of r.worktrees) {
        if (!wt.main && !seen.has(wt.path)) {
          seen.add(wt.path);
          paths.push(wt.path);
        }
      }
    }
    return paths;
  });

  createEffect(
    () => ({
      open: props.open,
      initialCwd: props.initialCwd,
      initialRuntime: props.initialRuntime,
      firstRepo: quickCwds()[0],
    }),
    (next) => {
      if (!next.open) return;
      if (next.initialCwd) {
        setCwd(next.initialCwd);
      } else if (!cwd() && next.firstRepo) {
        setCwd(next.firstRepo);
      }
      if (next.initialRuntime === "pty_tui") {
        setCreateMode("pty_tui");
      } else {
        setCreateMode("acp");
      }
    },
  );

  function toggleBotSelection(botId: string) {
    setSelectedBotIds((prev) =>
      prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId],
    );
  }

  async function handleSubmit() {
    const trimmedCwd = cwd().trim();
    if (!trimmedCwd) {
      props.onError("Working directory is required");
      return;
    }
    setSubmitting(true);
    try {
      const mode = createMode();
      if (mode === "room") {
        const createdRoom = await api.createRoom({
          title: title().trim() || undefined,
          cwd: trimmedCwd,
          bot_ids: selectedBotIds(),
          concurrency_mode: "serial",
          max_bot_hops: maxBotHops(),
        });
        props.onOpenChange(false);
        setTitle("");
        setSelectedBotIds([]);
        props.onCreatedRoom(createdRoom);
        return;
      }

      const created = await api.createSession({
        agent: agent(),
        cwd: trimmedCwd,
        title: title().trim() || undefined,
        runtime_kind: mode === "pty_tui" ? "pty_tui" : "acp",
        permission_mode: permissionMode(),
        isolate_worktree: isolateWorktree() || undefined,
        worktree_branch:
          isolateWorktree() && worktreeBranch().trim() ? worktreeBranch().trim() : undefined,
      });
      props.onOpenChange(false);
      setTitle("");
      setIsolateWorktree(false);
      setWorktreeBranch("");
      if (isTerminalSummary(created)) {
        props.onCreatedTerminal(created);
      } else {
        props.onCreatedSession(created);
      }
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <BottomSheet
      open={props.open}
      onOpenChange={(o) => props.onOpenChange(o)}
      title={createMode() === "room" ? "New Multi-Bot Room" : "New Session or Room"}
      description="Start a 1:1 ACP chat, a multi-bot Room, or an interactive PTY terminal."
      tall
    >
      <div class="space-y-4 pb-3">
        {/* Mode Toggle */}
        <div>
          <label class="mb-1.5 block text-xs font-medium text-muted-foreground">Mode</label>
          <div class="grid grid-cols-3 gap-1.5">
            <button
              type="button"
              data-create-mode="acp"
              onClick={() => setCreateMode("acp")}
              class={[
                "flex flex-col rounded-xl border p-2.5 text-left transition-colors cursor-pointer touch-manipulation",
                createMode() === "acp"
                  ? "border-primary bg-accent text-foreground"
                  : "border-border bg-background text-muted-foreground",
              ].join(" ")}
            >
              <span class="text-xs font-semibold text-foreground">1:1 Chat</span>
              <span class="mt-0.5 text-[10px] text-muted-foreground">Single ACP agent</span>
            </button>
            <button
              type="button"
              data-create-mode="room"
              onClick={() => setCreateMode("room")}
              class={[
                "flex flex-col rounded-xl border p-2.5 text-left transition-colors cursor-pointer touch-manipulation",
                createMode() === "room"
                  ? "border-primary bg-accent text-foreground"
                  : "border-border bg-background text-muted-foreground",
              ].join(" ")}
            >
              <span class="text-xs font-semibold text-foreground">Bot Room</span>
              <span class="mt-0.5 text-[10px] text-muted-foreground">Multi-bot @tags</span>
            </button>
            <button
              type="button"
              data-create-mode="pty_tui"
              onClick={() => setCreateMode("pty_tui")}
              class={[
                "flex flex-col rounded-xl border p-2.5 text-left transition-colors cursor-pointer touch-manipulation",
                createMode() === "pty_tui"
                  ? "border-primary bg-accent text-foreground"
                  : "border-border bg-background text-muted-foreground",
              ].join(" ")}
            >
              <span class="text-xs font-semibold text-foreground">PTY TUI</span>
              <span class="mt-0.5 text-[10px] text-muted-foreground">Ghostty shell</span>
            </button>
          </div>
        </div>

        {/* Multi-Bot Room Bot Picker */}
        <Show when={createMode() === "room"}>
          <div class="space-y-2.5">
            <div class="flex items-center justify-between gap-2">
              <label class="block text-xs font-medium text-muted-foreground">
                Select Bots ({selectedBotIds().length} selected)
              </label>
              <button
                type="button"
                onClick={() => props.onOpenBotsManager()}
                class="rounded-md border border-border bg-secondary px-2 py-1 text-[11px] font-semibold text-foreground active:bg-accent cursor-pointer touch-manipulation"
              >
                + Manage Bots
              </button>
            </div>
            <Show
              when={props.bots.length > 0}
              fallback={
                <div class="rounded-xl border border-border bg-background p-3.5 text-center space-y-2">
                  <div class="text-xs text-muted-foreground">
                    Create bot personas first (or create an empty room and add bots later).
                  </div>
                  <UiButton variant="secondary" size="sm" onClick={() => props.onOpenBotsManager()}>
                    + Create First Bot
                  </UiButton>
                </div>
              }
            >
              <div class="space-y-1.5 max-h-48 overflow-y-auto scroll-touch">
                <For each={props.bots} keyed={(b) => b.id}>
                  {(bot) => {
                    const selected = () => selectedBotIds().includes(bot().id);
                    const style = () => botColorStyle(bot().color);
                    return (
                      <button
                        type="button"
                        onClick={() => toggleBotSelection(bot().id)}
                        class={[
                          "flex w-full items-center justify-between gap-2.5 rounded-xl border px-3 py-2 text-left transition-colors cursor-pointer touch-manipulation",
                          selected()
                            ? "border-emerald-500/50 bg-emerald-500/10"
                            : "border-border bg-background",
                        ].join(" ")}
                      >
                        <div class="flex items-center gap-2 min-w-0">
                          <span
                            class={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border text-sm ${style().badge}`}
                          >
                            {bot().avatar}
                          </span>
                          <div class="min-w-0">
                            <div class="flex items-center gap-1.5 text-xs">
                              <span class="font-semibold text-foreground truncate">
                                {bot().name}
                              </span>
                              <span class={`font-mono ${style().text}`}>@{bot().slug}</span>
                            </div>
                            <div class="truncate text-[11px] text-muted-foreground">
                              {bot().role || agentShortName(bot().agent)}
                            </div>
                          </div>
                        </div>
                        <span class="text-xs font-bold text-emerald-400 shrink-0">
                          {selected() ? "✓" : "+"}
                        </span>
                      </button>
                    );
                  }}
                </For>
              </div>
            </Show>

            <div class="flex items-center justify-between gap-2 rounded-xl border border-border bg-background px-3 py-2">
              <div class="text-xs">
                <div class="font-medium text-foreground">Max Bot-to-Bot Hops</div>
                <div class="text-[10px] text-muted-foreground">
                  Pauses automatic bot handoffs after N turns
                </div>
              </div>
              <div class="flex items-center gap-1">
                {[3, 6, 10, 15].map((n) => (
                  <button
                    type="button"
                    onClick={() => setMaxBotHops(n)}
                    class={[
                      "rounded-lg border px-2 py-1 font-mono text-[11px] font-semibold cursor-pointer touch-manipulation",
                      maxBotHops() === n
                        ? "border-primary bg-accent text-foreground"
                        : "border-border bg-card text-muted-foreground",
                    ].join(" ")}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </Show>

        {/* 4 Agent Cards (1:1 Chat & PTY TUI) */}
        <Show when={createMode() !== "room"}>
          <div>
            <label class="mb-1.5 block text-xs font-medium text-muted-foreground">Agent</label>
            <div class="grid grid-cols-2 gap-2">
              <For each={agentsList()} keyed={(a) => a.agent}>
                {(info) => (
                  <button
                    type="button"
                    onClick={() => setAgent(info().agent)}
                    class={[
                      "flex flex-col gap-1 rounded-xl border p-3 text-left transition-colors",
                      agent() === info().agent
                        ? "border-primary bg-accent text-foreground"
                        : "border-border bg-background text-muted-foreground",
                      !info().available ? "opacity-55" : "",
                    ].join(" ")}
                  >
                    <div class="flex items-center justify-between gap-1.5">
                      <span class="truncate text-sm font-semibold text-foreground">
                        {agentDisplayName(info().agent)}
                      </span>
                      <Badge variant={info().available ? "success" : "secondary"}>
                        {info().available ? "ready" : "off"}
                      </Badge>
                    </div>
                    <span class="truncate font-mono text-[11px] text-muted-foreground">
                      {info().command}
                    </span>
                  </button>
                )}
              </For>
            </div>
          </div>
        </Show>

        {/* Permission Mode */}
        <Show when={createMode() === "acp"}>
          <div>
            <label class="mb-1.5 block text-xs font-medium text-muted-foreground">
              Permission Mode
            </label>
            <div class="grid grid-cols-3 gap-1.5">
              <For each={PERMISSION_MODES}>
                {(pm) => (
                  <button
                    type="button"
                    onClick={() => setPermissionMode(pm.value)}
                    class={[
                      "flex flex-col rounded-xl border px-2.5 py-2 text-left transition-colors",
                      permissionMode() === pm.value
                        ? "border-primary bg-accent text-foreground"
                        : "border-border bg-background text-muted-foreground",
                    ].join(" ")}
                  >
                    <span class="text-xs font-semibold text-foreground">{pm.label}</span>
                    <span class="text-[10px] text-muted-foreground">{pm.desc}</span>
                  </button>
                )}
              </For>
            </div>
          </div>
        </Show>

        {/* Working Directory + Quick Chips */}
        <div>
          <label class="mb-1.5 block text-xs font-medium text-muted-foreground">
            Working Directory
          </label>
          <Show when={quickCwds().length > 0}>
            <div class="mb-2 flex gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
              <For each={quickCwds()}>
                {(path) => (
                  <button
                    type="button"
                    onClick={() => setCwd(path)}
                    class={[
                      "shrink-0 rounded-full border px-3 py-1 font-mono text-xs transition-colors",
                      cwd() === path
                        ? "border-primary bg-accent text-foreground"
                        : "border-border bg-background text-muted-foreground",
                    ].join(" ")}
                  >
                    {folderName(path)}
                  </button>
                )}
              </For>
            </div>
          </Show>
          <input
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

        {/* Isolate Git Worktree (only for 1:1 / PTY; rooms run serial on any folder) */}
        <Show when={createMode() !== "room"}>
          <div class="rounded-xl border border-border bg-background/70 p-3 space-y-2.5">
            <label class="flex items-center justify-between gap-3 cursor-pointer">
              <div class="min-w-0">
                <div class="text-sm font-medium text-foreground">Isolate Git Worktree</div>
                <div class="text-[11px] text-muted-foreground">
                  Create a dedicated branch & checkout for this agent
                </div>
              </div>
              <input
                type="checkbox"
                checked={isolateWorktree()}
                onChange={(e) => setIsolateWorktree(e.currentTarget.checked)}
                class="h-5 w-5 rounded border-input accent-emerald-500 shrink-0"
              />
            </label>
            <Show when={isolateWorktree()}>
              <div>
                <label class="mb-1 block text-xs text-muted-foreground">
                  Branch Name (optional)
                </label>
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

        {/* Optional Title */}
        <div>
          <label class="mb-1.5 block text-xs font-medium text-muted-foreground">
            Title (optional)
          </label>
          <input
            type="text"
            value={title()}
            onInput={(e) => setTitle(e.currentTarget.value)}
            placeholder={
              createMode() === "room"
                ? "e.g. Auth Refactor Room"
                : "e.g. Review PR comments"
            }
            class={INPUT_CLS}
          />
        </div>

        <UiButton
          size="lg"
          class="w-full"
          disabled={submitting()}
          onClick={handleSubmit}
        >
          {submitting()
            ? "Starting…"
            : createMode() === "room"
              ? "Create Bot Room"
              : createMode() === "pty_tui"
                ? "Launch PTY Terminal"
                : "Start ACP Session"}
        </UiButton>
      </div>
    </BottomSheet>
  );
}
