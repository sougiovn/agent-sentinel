import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/solid";
import { isTerminalSummary } from "@sentinel/ui-kit/daemon";
import { agentDisplayName } from "@sentinel/ui-kit/lib";
import { api } from "../lib/api";
import type {
  AgentAvailability,
  AgentKind,
  PermissionMode,
  RuntimeKind,
  SessionSummary,
  TerminalSummary,
} from "@sentinel/ui-kit/daemon";
import { Badge, INPUT_CLS, UiButton } from "./ui/primitives";

const DEFAULT_AGENTS: AgentAvailability[] = [
  { agent: "agy", command: "agy acp", available: true, acp_supported: true },
  { agent: "opencode", command: "opencode acp", available: true, acp_supported: true },
  { agent: "codex", command: "codex", available: true, acp_supported: true },
  { agent: "claude", command: "claude", available: true, acp_supported: true },
];

const PERMISSION_MODES: Array<{ value: PermissionMode; label: string; desc: string }> = [
  { value: "ask", label: "Ask", desc: "Prompt before tool/file edits" },
  { value: "auto_edit", label: "Auto-Edit", desc: "Auto-approve edits, ask for shell" },
  { value: "auto_all", label: "Auto-All", desc: "Auto-approve all tool calls" },
];

export function NewSessionDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  availableAgents: AgentAvailability[];
  initialCwd?: string;
  initialRuntime?: RuntimeKind;
  onCreatedSession: (session: SessionSummary) => void;
  onCreatedTerminal: (terminal: TerminalSummary) => void;
  onError: (msg: string) => void;
}) {
  const [agent, setAgent] = createSignal<AgentKind>("claude");
  const [runtimeKind, setRuntimeKind] = createSignal<RuntimeKind>("acp");
  const [permissionMode, setPermissionMode] = createSignal<PermissionMode>("ask");
  const [cwd, setCwd] = createSignal("~");
  const [title, setTitle] = createSignal("");
  const [model, setModel] = createSignal("");
  const [effort, setEffort] = createSignal("");
  const [isolateWorktree, setIsolateWorktree] = createSignal(false);
  const [worktreeBranch, setWorktreeBranch] = createSignal("");
  const [submitting, setSubmitting] = createSignal(false);

  const agentsList = createMemo(() =>
    props.availableAgents.length > 0 ? props.availableAgents : DEFAULT_AGENTS,
  );

  // Sync initial cwd / runtime when dialog opens
  createEffect(
    () => ({ open: props.open, cwd: props.initialCwd, rt: props.initialRuntime }),
    (next) => {
      if (!next.open) return;
      if (next.cwd) setCwd(next.cwd);
      if (next.rt) setRuntimeKind(next.rt);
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
        model: model().trim() || undefined,
        effort: effort().trim() || undefined,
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
    <Dialog open={props.open} onOpenChange={(o) => props.onOpenChange(o)}>
      <DialogBackdrop class="fixed inset-0 z-40 bg-black/70 backdrop-blur-xs" />
      <DialogContent class="fixed left-1/2 top-1/2 z-50 w-full max-w-lg -translate-x-1/2 -translate-y-1/2 rounded-lg border border-border bg-card p-5 shadow-xl">
        <DialogTitle class="text-sm font-semibold">New Agent Session</DialogTitle>
        <DialogDescription class="mt-1 text-xs text-muted-foreground">
          Spawn a coding agent in sentinel-daemon via structured ACP or as a pure TUI inside
          libghostty-vt.
        </DialogDescription>

        <div class="mt-4 space-y-3.5 text-xs">
          {/* Runtime Mode */}
          <div>
            <label class="mb-1.5 block font-medium text-muted-foreground">Runtime Mode</label>
            <div class="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setRuntimeKind("acp")}
                class={[
                  "flex flex-col gap-0.5 rounded-md border px-3 py-2 text-left transition-colors cursor-pointer",
                  runtimeKind() === "acp"
                    ? "border-primary bg-accent text-foreground"
                    : "border-border bg-background text-muted-foreground hover:bg-muted",
                ]}
              >
                <span class="font-medium text-foreground">ACP (Structured Chat)</span>
                <span class="text-[11px] text-muted-foreground">
                  Timeline, tool calls & inline approvals
                </span>
              </button>
              <button
                type="button"
                onClick={() => setRuntimeKind("pty_tui")}
                class={[
                  "flex flex-col gap-0.5 rounded-md border px-3 py-2 text-left transition-colors cursor-pointer",
                  runtimeKind() === "pty_tui"
                    ? "border-primary bg-accent text-foreground"
                    : "border-border bg-background text-muted-foreground hover:bg-muted",
                ]}
              >
                <span class="font-medium text-foreground">Pure TUI (libghostty)</span>
                <span class="text-[11px] text-muted-foreground">
                  Interactive agent CLI in embedded PTY
                </span>
              </button>
            </div>
          </div>

          {/* Agent Picker */}
          <div>
            <label class="mb-1.5 block font-medium text-muted-foreground">Agent</label>
            <div class="grid grid-cols-2 gap-1.5">
              <For each={agentsList()} keyed={(a) => a.agent}>
                {(info) => (
                  <button
                    type="button"
                    onClick={() => setAgent(info().agent)}
                    class={[
                      "flex items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-left transition-colors cursor-pointer",
                      agent() === info().agent
                        ? "border-primary bg-accent text-foreground"
                        : "border-border bg-background text-muted-foreground hover:bg-muted",
                      { "opacity-60": !info().available },
                    ]}
                  >
                    <div class="min-w-0">
                      <div class="truncate font-medium text-foreground">
                        {agentDisplayName(info().agent)}
                      </div>
                      <div class="truncate font-mono text-[10px] text-muted-foreground">
                        {info().command}
                      </div>
                    </div>
                    <Badge variant={info().available ? "success" : "secondary"}>
                      {info().available ? "ready" : "missing"}
                    </Badge>
                  </button>
                )}
              </For>
            </div>
          </div>

          {/* Permission Mode (for ACP) */}
          <Show when={runtimeKind() === "acp"}>
            <div>
              <label class="mb-1.5 block font-medium text-muted-foreground">Permission Mode</label>
              <div class="grid grid-cols-3 gap-1.5">
                <For each={PERMISSION_MODES}>
                  {(pm) => (
                    <button
                      type="button"
                      onClick={() => setPermissionMode(pm.value)}
                      class={[
                        "flex flex-col gap-0.5 rounded-md border px-2.5 py-2 text-left transition-colors cursor-pointer",
                        permissionMode() === pm.value
                          ? "border-primary bg-accent text-foreground"
                          : "border-border bg-background text-muted-foreground hover:bg-muted",
                      ]}
                    >
                      <span class="font-medium text-foreground">{pm.label}</span>
                      <span class="text-[10px] text-muted-foreground leading-tight">{pm.desc}</span>
                    </button>
                  )}
                </For>
              </div>
            </div>
          </Show>

          {/* Working Directory */}
          <div>
            <label class="mb-1 block font-medium text-muted-foreground">Working Directory</label>
            <input
              type="text"
              value={cwd()}
              onInput={(e) => setCwd(e.currentTarget.value)}
              placeholder="/path/to/repo"
              class={`${INPUT_CLS} font-mono`}
            />
          </div>

          {/* 1-Click Git Worktree Isolation */}
          <div class="rounded-md border border-border/80 bg-background/60 p-2.5 space-y-2">
            <label class="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={isolateWorktree()}
                onChange={(e) => setIsolateWorktree(e.currentTarget.checked)}
                class="mt-0.5 rounded border-input accent-primary cursor-pointer"
              />
              <div class="min-w-0">
                <div class="font-medium text-foreground">Isolate in Git Worktree (1-click)</div>
                <div class="text-[11px] text-muted-foreground">
                  Create a fresh branch and isolated git worktree so this agent works independently
                  from your main checkout.
                </div>
              </div>
            </label>
            <Show when={isolateWorktree()}>
              <div class="pl-5">
                <label class="mb-1 block text-[11px] text-muted-foreground">
                  Worktree Branch Name (optional)
                </label>
                <input
                  type="text"
                  value={worktreeBranch()}
                  onInput={(e) => setWorktreeBranch(e.currentTarget.value)}
                  placeholder="sentinel/<auto>"
                  class={`${INPUT_CLS} font-mono`}
                />
              </div>
            </Show>
          </div>

          {/* Title + Optional Model / Effort */}
          <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div class="sm:col-span-3">
              <label class="mb-1 block font-medium text-muted-foreground">Title (optional)</label>
              <input
                type="text"
                value={title()}
                onInput={(e) => setTitle(e.currentTarget.value)}
                placeholder="e.g. Fix PR review comments"
                class={INPUT_CLS}
              />
            </div>
            <Show when={runtimeKind() === "acp"}>
              <div class="sm:col-span-2">
                <label class="mb-1 block font-medium text-muted-foreground">Model (optional)</label>
                <input
                  type="text"
                  value={model()}
                  onInput={(e) => setModel(e.currentTarget.value)}
                  placeholder="default"
                  class={`${INPUT_CLS} font-mono`}
                />
              </div>
              <div>
                <label class="mb-1 block font-medium text-muted-foreground">Effort</label>
                <input
                  type="text"
                  value={effort()}
                  onInput={(e) => setEffort(e.currentTarget.value)}
                  placeholder="default"
                  class={`${INPUT_CLS} font-mono`}
                />
              </div>
            </Show>
          </div>
        </div>

        <div class="mt-5 flex justify-end gap-2">
          <DialogClose class="inline-flex h-8 items-center rounded-md border border-border px-3 text-xs font-medium hover:bg-accent cursor-pointer">
            Cancel
          </DialogClose>
          <UiButton disabled={submitting()} onClick={handleSubmit}>
            {submitting()
              ? "Starting…"
              : runtimeKind() === "pty_tui"
                ? "Launch TUI Terminal"
                : "Start ACP Session"}
          </UiButton>
        </div>
      </DialogContent>
    </Dialog>
  );
}
