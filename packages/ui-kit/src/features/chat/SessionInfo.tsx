import { For, Show, createMemo, createSignal } from "solid-js";
import { useToasts } from "../../app/toasts";
import { Overlay } from "../../components/Overlay";
import { LeashLoader } from "../../components/LeashLoader";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { SessionConfigOptionInfo, SessionSummary, SessionUsage } from "../../daemon/generated/protocol";
import { upsertSession } from "../../daemon/state";
import { usePlatform } from "../../platform";
import { useFeatures } from "../context";
import { useSessionControls } from "./useSessionControls";
import { groupSelectOptions } from "../../lib/select-groups";
import {
  agentShortName,
  contextUsagePercent,
  folderName,
  formatCost,
  formatTokenCount,
  statusDotClass,
} from "../../lib/format";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function findOption(options: SessionConfigOptionInfo[], key: string): SessionConfigOptionInfo | null {
  return options.find((o) => o.category?.toLowerCase() === key || o.id.toLowerCase() === key) ?? null;
}

function currentChoiceName(opt: SessionConfigOptionInfo | null): string | null {
  if (!opt) return null;
  return opt.options.find((c) => c.value === opt.current_value)?.name || opt.current_value;
}

/** The ACP model / thinking-level options the agent exposes, and what is selected. */
export function sessionModel(session: () => SessionSummary) {
  const options = createMemo(() => session().config_options ?? []);
  const model = createMemo(() => findOption(options(), "model"));
  const effort = createMemo(() => findOption(options(), "thought_level"));
  return {
    model,
    effort,
    modelName: () => currentChoiceName(model()) ?? session().model ?? null,
    modelId: () => model()?.current_value ?? session().model ?? null,
    effortName: () => currentChoiceName(effort()) ?? session().effort ?? null,
  };
}

export function contextStrokeColor(percent: number | null): string {
  if (percent === null) return "transparent";
  if (percent >= 90) return "#ef4444";
  if (percent >= 70) return "#f59e0b";
  return "currentColor";
}

/** Opens the actions drawer; its ring shows how full the context window is. */
export function DrawerTriggerButton(props: { percent: number | null; onClick: () => void }) {
  const radius = 16.75;
  const circumference = 2 * Math.PI * radius;
  const ratio = () => (props.percent === null ? 0 : Math.max(0, Math.min(1, props.percent / 100)));
  const label = () =>
    props.percent !== null ? `Open actions (${Math.round(props.percent)}% context used)` : "Open actions";
  return (
    <button
      type="button"
      onClick={() => props.onClick()}
      aria-label={label()}
      title={label()}
      data-session-drawer-trigger="true"
      class="relative flex h-full w-full shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-full border border-border bg-popover/90 text-foreground shadow-lg backdrop-blur-sm transition-colors hover:bg-accent active:bg-accent"
    >
      <svg viewBox="0 0 36 36" class="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true">
        <circle cx="18" cy="18" r={radius} fill="none" stroke="currentColor" stroke-opacity="0.16" stroke-width="1.8" />
        <Show when={ratio() > 0}>
          <circle
            cx="18"
            cy="18"
            r={radius}
            fill="none"
            stroke={contextStrokeColor(props.percent)}
            stroke-width="2.1"
            stroke-dasharray={`${circumference}`}
            stroke-dashoffset={`${circumference * (1 - ratio())}`}
            transform="rotate(-90 18 18)"
            class="transition-[stroke-dashoffset,stroke] duration-300 ease-out"
          />
        </Show>
        <path d="M20.5 12h3a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-3V12Z" fill="currentColor" fill-opacity="0.28" />
        <rect x="10.5" y="12" width="15" height="12" rx="2" fill="none" stroke="currentColor" stroke-width="1.5" />
        <line x1="20.5" y1="12" x2="20.5" y2="24" stroke="currentColor" stroke-width="1.5" />
      </svg>
    </button>
  );
}

/** Buttons for each of the agent's permission modes; a note when the agent has none. */
export function AgentModeChoices(props: {
  option: SessionConfigOptionInfo | null;
  disabled?: boolean;
  onPick: (value: string) => void;
  label: string;
  compact?: boolean;
}) {
  return (
    <Show
      when={props.option}
      fallback={<p class="text-xs text-muted-foreground">This agent has no permission modes; it asks for every tool it needs.</p>}
    >
      {(opt) => (
        <div role="group" aria-label={props.label} class="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
          <For each={opt().options} keyed={(c) => c.value}>
            {(choice) => (
              <button
                type="button"
                data-agent-mode={choice().value}
                aria-pressed={opt().current_value === choice().value ? "true" : "false"}
                disabled={props.disabled}
                title={choice().description ?? undefined}
                onClick={() => opt().current_value !== choice().value && props.onPick(choice().value)}
                class={[
                  "cursor-pointer touch-manipulation border font-semibold transition-colors disabled:opacity-50",
                  props.compact ? "rounded-lg py-1.5 text-[11px]" : "rounded-xl py-2.5 text-xs",
                  opt().current_value === choice().value
                    ? "border-primary bg-accent text-foreground"
                    : "border-border bg-background text-muted-foreground hover:text-foreground active:text-foreground",
                ].join(" ")}
              >
                {choice().name}
              </button>
            )}
          </For>
        </div>
      )}
    </Show>
  );
}

export function PermissionModePicker(props: { session: SessionSummary }) {
  const controls = useSessionControls(() => props.session);
  return (
    <AgentModeChoices
      label="Permission mode"
      option={controls.mode()}
      disabled={controls.configBusyId() !== null || props.session.status === "exited"}
      onPick={controls.setMode}
    />
  );
}

function TokenCell(props: { label: string; value: number | null | undefined; class?: string }) {
  return (
    <div class="rounded-lg border border-border/60 bg-card/60 px-2.5 py-1.5">
      <div class="text-[10px] uppercase tracking-wide text-muted-foreground">{props.label}</div>
      <div class={["mt-0.5 font-mono text-xs font-semibold", props.class ?? "text-foreground"].join(" ")} title={String(props.value ?? "")}>
        {formatTokenCount(props.value)}
      </div>
    </div>
  );
}

function meterClass(p: number): "red" | "amber" | "plain" {
  return p >= 90 ? "red" : p >= 70 ? "amber" : "plain";
}

/** Context window usage and token breakdown, shared by session/room panels and the topbar overlay. */
export function ContextUsageStats(props: {
  usage: SessionUsage | null | undefined;
  evalCostUsd?: number;
  evalCount?: number;
}) {
  const usage = () => props.usage ?? null;
  const percent = createMemo(() => contextUsagePercent(usage()));
  const hasBreakdown = createMemo(() => {
    const u = usage();
    return Boolean(
      u &&
        (u.input_tokens != null ||
          u.output_tokens != null ||
          u.cached_read_tokens != null ||
          u.cached_write_tokens != null ||
          u.thought_tokens != null ||
          u.total_tokens != null),
    );
  });
  return (
    <div data-context-usage-stats="" class="space-y-1.5 rounded-xl border border-border bg-background p-3">
      <div class="flex items-center justify-between gap-2 text-xs">
        <span class="font-medium text-muted-foreground">Context window</span>
        <Show when={percent() !== null ? percent() : null} keyed fallback={<span class="font-mono text-muted-foreground">—</span>}>
          {(p: number) => (
            <span
              class={[
                "font-mono font-semibold",
                { red: "text-status-error", amber: "text-status-waiting", plain: "text-foreground" }[meterClass(p)],
              ].join(" ")}
            >
              {p >= 10 ? `${Math.round(p)}%` : `${p.toFixed(1)}%`}
            </span>
          )}
        </Show>
      </div>
      <div class="h-2 w-full overflow-hidden rounded-full bg-muted">
        <div
          class={[
            "h-full rounded-full transition-[width,background-color] duration-300 ease-out",
            { red: "bg-status-error", amber: "bg-status-waiting", plain: "bg-action" }[meterClass(percent() ?? 0)],
          ].join(" ")}
          style={{ width: `${percent() ?? 0}%` }}
        />
      </div>
      <div class="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <Show
          when={usage()?.context_used != null && (usage()?.context_size ?? 0) > 0}
          fallback={<span>Waiting for agent context metrics</span>}
        >
          <span class="font-mono">
            {formatTokenCount(usage()?.context_used)} / {formatTokenCount(usage()?.context_size)} tokens
          </span>
        </Show>
        <Show when={usage()?.cost_amount != null || (props.evalCostUsd ?? 0) > 0}>
          <span class="font-mono text-status-running" title={`${props.evalCount ?? 0} evaluations`}>
            {usage()?.cost_amount != null
              ? formatCost(usage()?.cost_amount, usage()?.cost_currency)
              : formatCost(props.evalCostUsd ?? 0, "USD")}
          </span>
        </Show>
      </div>
      <Show when={hasBreakdown()}>
        <div class="grid grid-cols-3 gap-1.5 border-t border-border/70 pt-2.5">
          <TokenCell label="Input" value={usage()?.input_tokens} />
          <TokenCell label="Output" value={usage()?.output_tokens} />
          <TokenCell label="Total" value={usage()?.total_tokens} />
          <TokenCell label="Cache read" value={usage()?.cached_read_tokens} class="text-status-running" />
          <TokenCell label="Cache write" value={usage()?.cached_write_tokens} class="text-status-waiting" />
          <TokenCell label="Reasoning" value={usage()?.thought_tokens} class="text-foreground" />
        </div>
      </Show>
    </div>
  );
}

/** Overlay opened from the topbar context ring, showing context and token statistics. */
export function ContextUsageOverlay(props: {
  session: SessionSummary;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Overlay
      open={props.open}
      onOpenChange={props.onOpenChange}
      title="Context usage"
      description={props.session.title || folderName(props.session.cwd)}
      size="sm"
    >
      <div data-context-usage-overlay="" class="pb-2">
        <ContextUsageStats
          usage={props.session.usage ?? null}
          evalCostUsd={props.session.eval_cost_usd}
          evalCount={props.session.eval_count}
        />
      </div>
    </Overlay>
  );
}

/**
 * Context and token usage, metadata, optional title/model controls, and session actions.
 * Rendered inside `SessionInfoOverlay` on narrow screens and inside the actions right rail on desktop.
 */
export function SessionMetadataContent(props: {
  session: SessionSummary;
  onDelete: () => void;
  /** "Convert to room": the caller opens the `PromoteRoomOverlay`. */
  onPromote: () => void;
  /** Called after an action that should dismiss the containing sheet or drawer. */
  onClose?: () => void;
  /** Include the inline title rename form (narrow sheet; wide uses the header breadcrumb). */
  showTitle?: boolean;
  /** Include the AI model & effort controls (narrow sheet; wide always shows them in the composer). */
  showModelControls?: boolean;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const platform = usePlatform();
  const features = useFeatures();
  const [pickerOpen, setPickerOpen] = createSignal(false);
  const controls = useSessionControls(() => props.session);
  const configBusyId = controls.configBusyId;
  const [actionBusy, setActionBusy] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [titleDraft, setTitleDraft] = createSignal<string | null>(null);
  const titleChanged = () => {
    const next = titleDraft()?.trim();
    return Boolean(next) && next !== props.session.title;
  };
  const model = sessionModel(() => props.session);

  async function selectConfig(configId: string, value: string, closePicker = false) {
    if ((await controls.selectConfig(configId, value)) && closePicker) setPickerOpen(false);
  }

  async function action(run: () => Promise<unknown>, close = true) {
    setActionBusy(true);
    try {
      await run();
      if (close) props.onClose?.();
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setActionBusy(false);
    }
  }

  // The agent names the session after its first prompt; a rename is the user's and the agent
  // never replaces it.
  async function saveTitle() {
    const next = titleDraft()?.trim();
    if (!next || next === props.session.title) return;
    setActionBusy(true);
    try {
      const updated = await daemon.api.renameSession(props.session.id, next);
      daemon.update((d) => upsertSession(d, updated));
      setTitleDraft(null);
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setActionBusy(false);
    }
  }

  async function copyCwd() {
    try {
      await platform.copyText(props.session.cwd);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // The clipboard can be unavailable on restricted origins.
    }
  }

  return (
    <div class="space-y-4 pb-2" data-session-metadata-sheet="true">
      <Show when={props.showTitle}>
        <form
          class="space-y-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            void saveTitle();
          }}
        >
          <label class="block text-xs font-medium text-muted-foreground" for={`session-title-${props.session.id}`}>
            Title
          </label>
          <div class="flex gap-2">
            <input
              id={`session-title-${props.session.id}`}
              type="text"
              value={titleDraft() ?? props.session.title}
              onInput={(e) => setTitleDraft(e.currentTarget.value)}
              maxlength={250}
              class={INPUT_CLS}
            />
            <Show when={titleChanged()}>
              <UiButton type="submit" size="md" disabled={actionBusy()}>
                Rename
              </UiButton>
            </Show>
          </div>
        </form>
      </Show>

      <Show when={props.showModelControls}>
        <div class="space-y-3 rounded-xl border border-border bg-background p-3">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <div class="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">AI model</div>
              <div class="mt-0.5 break-words text-sm font-semibold text-foreground" data-active-model-name="true">
                {model.modelName() ?? "Default (agent-managed)"}
              </div>
              <Show when={model.modelId() && model.modelId() !== model.modelName() ? model.modelId() : null}>
                {(mid) => <div class="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">{mid()}</div>}
              </Show>
            </div>
            <Show when={(model.model()?.options.length ?? 0) > 1}>
              <button
                type="button"
                disabled={configBusyId() !== null}
                onClick={() => setPickerOpen((v) => !v)}
                data-toggle-model-picker="true"
                class="shrink-0 cursor-pointer touch-manipulation rounded-lg border border-border bg-secondary px-2.5 py-1.5 text-xs font-semibold text-foreground transition-colors hover:bg-accent active:bg-accent disabled:opacity-45"
              >
                {configBusyId() === model.model()?.id ? (
                  <span class="inline-flex items-center gap-1.5">
                    <LeashLoader class="h-4 w-4" />
                    Switching…
                  </span>
                ) : pickerOpen() ? (
                  "Done"
                ) : (
                  "Change"
                )}
              </button>
            </Show>
          </div>

          <Show when={pickerOpen() ? model.model() : null}>
            {(opt) => {
              const grouped = createMemo(() => groupSelectOptions(opt().options, { inferProviderFromSlash: true }));
              const renderChoice = (choice: () => SessionConfigOptionInfo["options"][number]) => {
                const selected = () => opt().current_value === choice().value;
                return (
                  <button
                    type="button"
                    disabled={configBusyId() !== null}
                    data-model-option={choice().value}
                    onClick={() => (selected() ? setPickerOpen(false) : void selectConfig(opt().id, choice().value, true))}
                    class={[
                      "flex w-full cursor-pointer touch-manipulation items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-foreground transition-colors disabled:opacity-50",
                      selected() ? "border-action/50 bg-action/10" : "border-border/70 bg-card/60 hover:bg-accent active:bg-accent",
                    ].join(" ")}
                  >
                    <div class="min-w-0">
                      <div class="truncate text-xs font-semibold">{choice().name}</div>
                      <Show when={choice().value !== choice().name}>
                        <div class="truncate font-mono text-[10px] text-muted-foreground">{choice().value}</div>
                      </Show>
                      <Show when={choice().description}>
                        {(desc) => <div class="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">{desc()}</div>}
                      </Show>
                    </div>
                    <Show when={selected()}>
                      <PhosphorIcon name="check" class="h-4 w-4 shrink-0 text-status-running" />
                    </Show>
                  </button>
                );
              };
              return (
                <div class="scroll-touch max-h-60 space-y-1.5 overflow-y-auto border-t border-border/70 pt-2.5" data-model-picker-list="true">
                  <Show
                    when={grouped().grouped}
                    fallback={<For each={opt().options} keyed={(c) => c.value}>{renderChoice}</For>}
                  >
                    <For each={grouped().groups}>
                      {(group) => (
                        <div data-model-picker-group={group.label ?? ""} class="space-y-1.5">
                          <Show when={group.label}>
                            {(label) => (
                              <div class="px-1 pt-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                                {label()}
                              </div>
                            )}
                          </Show>
                          <For each={group.options} keyed={(c) => c.value}>{renderChoice}</For>
                        </div>
                      )}
                    </For>
                  </Show>
                </div>
              );
            }}
          </Show>

          <Show when={(model.effort()?.options.length ?? 0) > 0 ? model.effort() : null}>
            {(opt) => (
              <div class="space-y-1.5 border-t border-border/70 pt-2.5">
                <div class="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span class="font-medium">{opt().name || "Thinking level"}</span>
                  <Show when={configBusyId() === opt().id}>
                    <span class="inline-flex items-center gap-1.5 font-mono text-[10px] text-action">
                      <LeashLoader class="h-3.5 w-3.5" />
                      Updating…
                    </span>
                  </Show>
                </div>
                <div class="flex flex-wrap gap-1.5">
                  <For each={opt().options} keyed={(c) => c.value}>
                    {(choice) => {
                      const selected = () => opt().current_value === choice().value;
                      return (
                        <button
                          type="button"
                          disabled={configBusyId() !== null}
                          data-effort-option={choice().value}
                          onClick={() => {
                            if (!selected()) void selectConfig(opt().id, choice().value);
                          }}
                          class={[
                            "min-w-[64px] flex-1 cursor-pointer touch-manipulation rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-colors disabled:opacity-50",
                            selected()
                              ? "border-primary bg-accent text-foreground"
                              : "border-border/70 bg-card/60 text-muted-foreground hover:text-foreground active:text-foreground",
                          ].join(" ")}
                        >
                          {choice().name}
                        </button>
                      );
                    }}
                  </For>
                </div>
              </div>
            )}
          </Show>

          <Show when={!model.model()}>
            <div class="text-[11px] text-muted-foreground">
              Live model switching appears when the agent session exposes ACP model options.
            </div>
          </Show>
        </div>
      </Show>

      <ContextUsageStats
        usage={props.session.usage ?? null}
        evalCostUsd={props.session.eval_cost_usd}
        evalCount={props.session.eval_count}
      />

      <div class="space-y-2 rounded-xl border border-border bg-background p-3 text-xs">
        <div>
          <div class="flex items-center justify-between gap-2">
            <span class="text-muted-foreground">Working directory</span>
            <button
              type="button"
              onClick={() => void copyCwd()}
              class="cursor-pointer rounded border border-border bg-secondary px-2 py-0.5 text-[10px] font-medium text-foreground hover:bg-accent active:bg-accent"
            >
              {copied() ? (
                <>
                  <PhosphorIcon name="check" class="mr-0.5 inline h-3 w-3" /> Copied
                </>
              ) : (
                "Copy"
              )}
            </button>
          </div>
          <div class="mt-1 break-all rounded-lg border border-border/60 bg-card/60 px-2.5 py-1.5 font-mono text-[11px] leading-snug text-foreground">
            {props.session.cwd}
          </div>
        </div>
        <div class="space-y-1.5 border-t border-border/70 pt-2">
          <div class="flex items-center justify-between gap-2">
            <span class="text-muted-foreground">Status</span>
            <span class="inline-flex items-center gap-1.5 font-mono text-foreground">
              <span class={`h-2 w-2 shrink-0 rounded-full ${statusDotClass(props.session.status)}`} />
              <span>{props.session.status}</span>
              <Show when={props.session.paused}>
                <Badge variant="warning">paused</Badge>
              </Show>
            </span>
          </div>
          <div class="flex justify-between gap-2">
            <span class="text-muted-foreground">Agent</span>
            <span class="font-mono text-foreground">{props.session.agent}</span>
          </div>
          <div class="flex justify-between gap-2">
            <span class="text-muted-foreground">Runtime</span>
            <span class="font-mono text-foreground">{props.session.runtime_kind}</span>
          </div>
          <Show when={props.session.worktree_branch}>
            {(br) => (
              <div class="flex justify-between gap-2">
                <span class="text-muted-foreground">Worktree branch</span>
                <span class="truncate font-mono text-status-running">{br()}</span>
              </div>
            )}
          </Show>
          <Show when={props.session.worktree_path && props.session.worktree_path !== props.session.cwd}>
            <div class="space-y-0.5">
              <div class="text-muted-foreground">Worktree path</div>
              <div class="break-all font-mono text-[11px] text-foreground/90">{props.session.worktree_path}</div>
            </div>
          </Show>
          <Show when={props.session.native_session_id}>
            {(nsid) => (
              <div class="flex justify-between gap-2">
                <span class="shrink-0 text-muted-foreground">Native ID</span>
                <span class="truncate font-mono text-[11px] text-muted-foreground">{nsid()}</span>
              </div>
            )}
          </Show>
          <Show when={props.session.last_error}>
            {(err) => <div class="break-words pt-1 text-status-error">Error: {err()}</div>}
          </Show>
        </div>
      </div>

      <div data-session-controls="true">
        <div class="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Session actions</div>
        <div class="space-y-2">
          <Show when={features.slots.rooms}>
            <UiButton
              variant="secondary"
              size="lg"
              class="w-full"
              disabled={actionBusy()}
              onClick={() => {
                props.onClose?.();
                props.onPromote();
              }}
            >
              + Add bots (convert to room)
            </UiButton>
          </Show>
          <UiButton
            variant="secondary"
            size="lg"
            class="w-full"
            disabled={actionBusy()}
            onClick={() => action(() => daemon.api.pauseSession(props.session.id, !props.session.paused))}
          >
            {props.session.paused ? "Resume session" : "Pause session"}
          </UiButton>
          <Show when={props.session.worktree_path || props.session.worktree_branch}>
            <UiButton
              variant="outline"
              size="lg"
              class="w-full"
              disabled={actionBusy()}
              title={props.session.worktree_path ? `Remove isolated worktree at ${props.session.worktree_path}` : undefined}
              onClick={() => action(() => daemon.api.cleanupWorktree(props.session.id))}
            >
              Cleanup worktree
            </UiButton>
          </Show>
          <UiButton
            variant="destructive"
            size="lg"
            class="w-full"
            disabled={actionBusy()}
            onClick={() => {
              props.onClose?.();
              props.onDelete();
            }}
          >
            Delete session
          </UiButton>
        </div>
      </div>
    </div>
  );
}

/** Model and thinking level, context and token usage, metadata and session actions. */
export function SessionInfoOverlay(props: {
  session: SessionSummary;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDelete: () => void;
  /** "Convert to room": the caller opens the `PromoteRoomOverlay`. */
  onPromote: () => void;
}) {
  return (
    <Overlay
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={props.session.title || folderName(props.session.cwd)}
      description={`${agentShortName(props.session.agent)} · ${props.session.status}`}
      size="md"
      tall
    >
      <Show when={props.open}>
        <SessionMetadataContent
          session={props.session}
          onDelete={props.onDelete}
          onPromote={props.onPromote}
          onClose={() => props.onOpenChange(false)}
          showTitle
          showModelControls
        />
      </Show>
    </Overlay>
  );
}
