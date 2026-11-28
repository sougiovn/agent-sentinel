import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { api, isTerminalSummary } from "../lib/api";
import { agentDisplayName, folderName } from "../lib/format";
import type {
  AgentAvailability,
  AgentKind,
  PermissionMode,
  RepoView,
  RuntimeKind,
  SessionSummary,
  TerminalSummary,
} from "../lib/types";
import { Badge, BottomSheet, INPUT_CLS, UiButton } from "./ui/primitives";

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
  repoView: RepoView | null;
  initialCwd?: string;
  initialRuntime?: RuntimeKind;
  onCreatedSession: (session: SessionSummary) => void;
  onCreatedTerminal: (terminal: TerminalSummary) => void;
  onError: (msg: string) => void;
}) {
  const [agent, setAgent] = createSignal<AgentKind>("agy");
  const [runtimeKind, setRuntimeKind] = createSignal<RuntimeKind>("acp");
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
      if (next.initialRuntime) {
        setRuntimeKind(next.initialRuntime);
      } else {
        setRuntimeKind("acp");
      }
    },
  );

  async function handleSubmit() {
    const trimmedCwd = cwd().trim();
    if (!trimmedCwd) {
      props.onError("Working directory is required");
      return;
    }
    setSubmitting(true);
    try {
      const created = await api.createSession({
        agent: agent(),
        cwd: trimmedCwd,
        title: title().trim() || undefined,
        runtime_kind: runtimeKind(),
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
      title="New Agent Session"
      description="Start a structured ACP chat or interactive PTY TUI session."
      tall
    >
      <div class="space-y-4 pb-3">
        {/* Runtime Toggle */}
        <div>
          <label class="mb-1.5 block text-xs font-medium text-muted-foreground">Mode</label>
          <div class="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setRuntimeKind("acp")}
              class={[
                "flex flex-col rounded-xl border p-3 text-left transition-colors",
                runtimeKind() === "acp"
                  ? "border-primary bg-accent text-foreground"
                  : "border-border bg-background text-muted-foreground",
              ].join(" ")}
            >
              <span class="text-sm font-semibold text-foreground">ACP Chat</span>
              <span class="mt-0.5 text-[11px] text-muted-foreground">
                Streaming markdown & 1-tap approvals
              </span>
            </button>
            <button
              type="button"
              onClick={() => setRuntimeKind("pty_tui")}
              class={[
                "flex flex-col rounded-xl border p-3 text-left transition-colors",
                runtimeKind() === "pty_tui"
                  ? "border-primary bg-accent text-foreground"
                  : "border-border bg-background text-muted-foreground",
              ].join(" ")}
            >
              <span class="text-sm font-semibold text-foreground">PTY TUI</span>
              <span class="mt-0.5 text-[11px] text-muted-foreground">
                Raw terminal session in Ghostty WASM
              </span>
            </button>
          </div>
        </div>

        {/* 4 Agent Cards */}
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

        {/* Permission Mode */}
        <Show when={runtimeKind() === "acp"}>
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

        {/* Isolate Git Worktree */}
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

        {/* Optional Title */}
        <div>
          <label class="mb-1.5 block text-xs font-medium text-muted-foreground">
            Title (optional)
          </label>
          <input
            type="text"
            value={title()}
            onInput={(e) => setTitle(e.currentTarget.value)}
            placeholder="e.g. Review PR comments"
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
            : runtimeKind() === "pty_tui"
              ? "Launch PTY Terminal"
              : "Start ACP Session"}
        </UiButton>
      </div>
    </BottomSheet>
  );
}
