import {
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  onSettled,
} from "solid-js";
import { usePlatform } from "@sentinel/ui-kit/platform";
import { api } from "../lib/api";
import {
  prepareImageForPrompt,
  promptImageDataUrl,
  type PreparedPromptImage,
  agentShortName,
  contextUsagePercent,
  folderName,
  formatCost,
  formatTimeShort,
  formatTokenCount,
  permissionModeLabel,
  sessionStatusVariant,
  statusDotClass,
  stringifyCompact,
  formatActivityGroupSummary,
  groupTimelineItems,
  type ActivityGroupEntry,
  SWIPE_EDGE_ZONE_PX,
  decideRightDrawerOpenAxis,
  shouldCompleteDrawerSwipe,
  type SwipeAxisDecision,
} from "@sentinel/ui-kit/lib";
import type {
  PendingApproval,
  PermissionMode,
  QueuedPrompt,
  SessionSummary,
  TerminalSummary,
  TimelineItem,
} from "@sentinel/ui-kit/daemon";
import { MarkdownText } from "./MarkdownText";
import { MobileDiffViewer } from "./MobileDiffViewer";
import { MobileTerminalPane } from "./MobileTerminalPane";
import { Badge, BottomSheet, SideDrawer, UiButton } from "./ui/primitives";

export type ChatSegment = "chat" | "diff" | "term";

const PERMISSION_MODES: PermissionMode[] = ["ask", "auto_edit", "auto_all"];

function hasOpenModalOrBlocker(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(
    document.querySelector('[role="dialog"], [data-swipe-block="true"]'),
  );
}

function shouldYieldToRightDrawerTarget(
  target: EventTarget | null,
  boundary: HTMLElement,
  startX: number,
  viewportWidth: number,
): boolean {
  // Always allow starting right at the right screen edge
  if (startX >= viewportWidth - SWIPE_EDGE_ZONE_PX) return false;
  if (!(target instanceof Element)) return false;

  let cur: Element | null = target;
  while (cur && cur !== boundary) {
    if (cur instanceof HTMLElement) {
      const tag = cur.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        cur.isContentEditable ||
        cur.classList.contains("sentinel-term-host") ||
        cur.dataset.swipeIgnore === "true"
      ) {
        return true;
      }

      // Yield to horizontally scrollable containers that still have room to scroll right
      if (cur.scrollWidth > cur.clientWidth + 2) {
        const style = window.getComputedStyle(cur);
        const ox = style.overflowX;
        const maxScrollLeft = cur.scrollWidth - cur.clientWidth;
        if ((ox === "auto" || ox === "scroll") && cur.scrollLeft < maxScrollLeft - 1) {
          return true;
        }
      }
    }
    cur = cur.parentElement;
  }

  return false;
}

function ThoughtAccordion(props: {
  text: string;
  tsMs: number;
  expandAllSignal?: { expanded: boolean; epoch: number };
}) {
  const [open, setOpen] = createSignal(false);

  createEffect(
    () => props.expandAllSignal?.epoch,
    (epoch) => {
      if (epoch && epoch > 0 && props.expandAllSignal) {
        setOpen(props.expandAllSignal.expanded);
      }
    },
  );

  const preview = createMemo(() => {
    const cleaned = props.text.replace(/\s+/g, " ").trim();
    return cleaned.length > 90 ? `${cleaned.slice(0, 90)}…` : cleaned;
  });

  return (
    <div class="rounded-xl border border-border/70 bg-background/80 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        class="flex w-full items-start justify-between gap-2 px-3 py-2 text-left text-xs text-muted-foreground active:bg-accent/50"
      >
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1.5 font-medium text-zinc-300">
            <span class="text-[10px]">{open() ? "▾" : "▸"}</span>
            <span>Thought</span>
            <span class="font-mono text-[10px] text-muted-foreground opacity-80">
              ({props.text.length} chars)
            </span>
          </div>
          <Show when={!open() && preview().length > 0}>
            <div class="mt-0.5 truncate text-[11px] text-muted-foreground/80">
              {preview()}
            </div>
          </Show>
        </div>
        <span class="text-[10px] opacity-70 shrink-0">{formatTimeShort(props.tsMs)}</span>
      </button>
      <Show when={open()}>
        <div class="border-t border-border/60 px-3 py-2 text-xs leading-relaxed text-zinc-300 whitespace-pre-wrap break-words">
          {props.text}
        </div>
      </Show>
    </div>
  );
}

function ToolCallChip(props: {
  title: string;
  kind: string;
  status: string;
  rawInput: unknown;
  rawOutput: unknown;
  tsMs?: number;
  expandAllSignal?: { expanded: boolean; epoch: number };
}) {
  const [open, setOpen] = createSignal(false);
  const inputStr = createMemo(() => stringifyCompact(props.rawInput));
  const outputStr = createMemo(() => stringifyCompact(props.rawOutput));
  const hasDetails = createMemo(() => inputStr().length > 0 || outputStr().length > 0);

  createEffect(
    () => props.expandAllSignal?.epoch,
    (epoch) => {
      if (epoch && epoch > 0 && props.expandAllSignal && hasDetails()) {
        setOpen(props.expandAllSignal.expanded);
      }
    },
  );

  return (
    <div class="rounded-xl border border-border/80 bg-background/80 overflow-hidden">
      <button
        type="button"
        onClick={() => hasDetails() && setOpen((v) => !v)}
        class="flex w-full items-center justify-between gap-2 px-3 py-2 text-left active:bg-accent/50"
      >
        <div class="flex items-center gap-2 min-w-0">
          <span class="font-mono text-[11px] text-emerald-400 shrink-0">⚙</span>
          <span class="truncate font-mono text-xs font-medium text-foreground">
            {props.title || props.kind || "tool_call"}
          </span>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <Show when={props.tsMs}>
            {(ts) => (
              <span class="text-[10px] text-muted-foreground opacity-75">
                {formatTimeShort(ts())}
              </span>
            )}
          </Show>
          <Badge variant={sessionStatusVariant(props.status)}>{props.status || "run"}</Badge>
          <Show when={hasDetails()}>
            <span class="text-[11px] text-muted-foreground">{open() ? "▾" : "▸"}</span>
          </Show>
        </div>
      </button>
      <Show when={open() && hasDetails()}>
        <div class="space-y-2 border-t border-border/60 bg-[#0c0d10] px-3 py-2.5 text-[11px]">
          <Show when={inputStr().length > 0}>
            <div>
              <div class="mb-1 font-semibold uppercase tracking-wide text-[10px] text-muted-foreground">
                Input
              </div>
              <pre class="max-h-48 overflow-auto rounded border border-border/60 bg-background p-2 font-mono text-[11px] text-zinc-200 whitespace-pre-wrap break-all">
                {inputStr()}
              </pre>
            </div>
          </Show>
          <Show when={outputStr().length > 0}>
            <div>
              <div class="mb-1 font-semibold uppercase tracking-wide text-[10px] text-muted-foreground">
                Output
              </div>
              <pre class="max-h-56 overflow-auto rounded border border-border/60 bg-background p-2 font-mono text-[11px] text-zinc-200 whitespace-pre-wrap break-all">
                {outputStr()}
              </pre>
            </div>
          </Show>
        </div>
      </Show>
    </div>
  );
}

function ActivityGroupPill(props: {
  group: ActivityGroupEntry;
  isLiveRunning: boolean;
  onOpen: () => void;
}) {
  const isRunning = createMemo(
    () => props.group.runningToolCount > 0 || props.isLiveRunning,
  );
  const summary = createMemo(() => formatActivityGroupSummary(props.group));

  return (
    <button
      type="button"
      onClick={() => props.onOpen()}
      class="flex w-full items-center justify-between gap-2 rounded-xl border border-border/70 bg-card/65 px-3 py-2 text-left transition-colors hover:bg-accent/50 active:bg-accent cursor-pointer touch-manipulation"
    >
      <div class="flex items-center gap-2 min-w-0">
        <Show
          when={isRunning()}
          fallback={
            <span
              class={[
                "flex h-4 w-4 shrink-0 items-center justify-center rounded-full font-mono text-[10px]",
                props.group.failedToolCount > 0
                  ? "bg-red-500/15 text-red-400"
                  : "bg-secondary text-muted-foreground",
              ].join(" ")}
            >
              ⚙
            </span>
          }
        >
          <span class="relative flex h-2.5 w-2.5 shrink-0">
            <span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-sky-400 opacity-75" />
            <span class="relative inline-flex h-2.5 w-2.5 rounded-full bg-sky-400" />
          </span>
        </Show>

        <div class="min-w-0">
          <div class="flex items-center gap-1.5 min-w-0">
            <span class="truncate text-xs font-medium text-zinc-300">
              {summary()}
            </span>
            <Show when={props.group.failedToolCount > 0}>
              <Badge variant="destructive">
                {props.group.failedToolCount} failed
              </Badge>
            </Show>
          </div>
          <Show when={isRunning() && props.group.latestActiveTitle}>
            {(title) => (
              <div class="truncate font-mono text-[11px] text-sky-400/90">
                {title()}
              </div>
            )}
          </Show>
        </div>
      </div>

      <div class="flex items-center gap-1.5 shrink-0 text-[11px] text-muted-foreground">
        <span>{formatTimeShort(props.group.lastTsMs)}</span>
        <span class="text-sm leading-none opacity-75">›</span>
      </div>
    </button>
  );
}

function InlineApprovalCard(props: {
  approval: PendingApproval;
  onResolve: (requestId: string, optionId: string | null) => Promise<void>;
}) {
  const [expanded, setExpanded] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const rawInputText = createMemo(() => stringifyCompact(props.approval.raw_input));

  async function decide(optionId: string | null) {
    setBusy(true);
    try {
      await props.onResolve(props.approval.request_id, optionId);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="rounded-xl border border-amber-500/45 bg-amber-950/35 p-3 shadow-lg">
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0">
          <div class="flex items-center gap-1.5">
            <Badge variant="warning">Approval Needed</Badge>
          </div>
          <div class="mt-1 text-sm font-semibold text-foreground break-words">
            {props.approval.title}
          </div>
        </div>
        <Show when={rawInputText().length > 0}>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            class="rounded-md border border-amber-500/30 bg-background/60 px-2 py-1 text-[11px] text-amber-200 shrink-0"
          >
            {expanded() ? "Hide" : "Input"}
          </button>
        </Show>
      </div>

      <Show when={expanded() && rawInputText().length > 0}>
        <pre class="mt-2 max-h-36 overflow-auto rounded-lg border border-border bg-[#0c0d10] p-2 font-mono text-[11px] text-zinc-200 whitespace-pre-wrap break-all">
          {rawInputText()}
        </pre>
      </Show>

      <div class="mt-2.5 flex flex-wrap gap-2">
        <Show
          when={props.approval.options.length > 0}
          fallback={
            <>
              <UiButton
                variant="success"
                size="md"
                class="flex-1"
                disabled={busy()}
                onClick={() => decide("allow")}
              >
                Allow
              </UiButton>
              <UiButton
                variant="destructive"
                size="md"
                class="flex-1"
                disabled={busy()}
                onClick={() => decide(null)}
              >
                Deny
              </UiButton>
            </>
          }
        >
          <For each={props.approval.options} keyed={(o) => o.option_id}>
            {(opt) => {
              const kind = () => opt().kind.toLowerCase();
              const variant = () =>
                kind().includes("reject") || kind().includes("deny")
                  ? "destructive"
                  : kind().includes("allow")
                    ? "success"
                    : "secondary";
              return (
                <UiButton
                  variant={variant()}
                  size="md"
                  class="flex-1 min-w-[100px]"
                  disabled={busy()}
                  onClick={() => decide(opt().option_id)}
                >
                  {opt().name}
                </UiButton>
              );
            }}
          </For>
          <UiButton
            variant="outline"
            size="md"
            disabled={busy()}
            onClick={() => decide(null)}
          >
            Deny
          </UiButton>
        </Show>
      </div>
    </div>
  );
}

function contextStrokeColor(percent: number | null): string {
  if (percent === null) return "transparent";
  if (percent >= 90) return "#ef4444";
  if (percent >= 70) return "#f59e0b";
  return "#fafafa";
}

function DrawerTriggerButton(props: {
  percent: number | null;
  onClick: () => void;
}) {
  const radius = 16.75;
  const circumference = 2 * Math.PI * radius;
  const ratio = createMemo(() => {
    const p = props.percent;
    if (p === null) return 0;
    return Math.max(0, Math.min(1, p / 100));
  });
  const dashOffset = createMemo(() => circumference * (1 - ratio()));
  const ariaLabel = createMemo(() =>
    props.percent !== null
      ? `Open actions drawer (${Math.round(props.percent)}% context used)`
      : "Open actions drawer",
  );

  return (
    <button
      type="button"
      onClick={() => props.onClick()}
      aria-label={ariaLabel()}
      title={ariaLabel()}
      data-session-drawer-trigger="true"
      class="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-zinc-800/90 text-foreground transition-colors active:bg-zinc-700 cursor-pointer touch-manipulation"
    >
      <svg
        viewBox="0 0 36 36"
        class="pointer-events-none absolute inset-0 h-full w-full"
        aria-hidden="true"
      >
        <circle
          cx="18"
          cy="18"
          r={radius}
          fill="none"
          stroke="rgba(255, 255, 255, 0.16)"
          stroke-width="1.8"
        />
        <Show when={ratio() > 0}>
          <circle
            cx="18"
            cy="18"
            r={radius}
            fill="none"
            stroke={contextStrokeColor(props.percent)}
            stroke-width="2.1"
            stroke-linecap="butt"
            stroke-dasharray={`${circumference}`}
            stroke-dashoffset={`${dashOffset()}`}
            transform="rotate(-90 18 18)"
            class="transition-[stroke-dashoffset,stroke] duration-300 ease-out"
          />
        </Show>
        {/* Right-side drawer icon (panel-right) */}
        <path
          d="M20.5 12h3a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-3V12Z"
          fill="rgba(250, 250, 250, 0.28)"
        />
        <rect
          x="10.5"
          y="12"
          width="15"
          height="12"
          rx="2"
          fill="none"
          stroke="#fafafa"
          stroke-width="1.5"
        />
        <line
          x1="20.5"
          y1="12"
          x2="20.5"
          y2="24"
          stroke="#fafafa"
          stroke-width="1.5"
        />
      </svg>
    </button>
  );
}

function ChatTimelineSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading session messages"
      class="space-y-3 py-1 animate-pulse"
    >
      <span class="sr-only">Loading session messages…</span>

      {/* User message bubble skeleton */}
      <div class="flex justify-end">
        <div class="w-[72%] max-w-xs rounded-2xl rounded-br-sm border border-zinc-700/50 bg-zinc-800/70 px-3.5 py-3 space-y-2">
          <div class="h-3 w-11/12 rounded bg-zinc-700/80" />
          <div class="h-3 w-3/5 rounded bg-zinc-700/60" />
        </div>
      </div>

      {/* Grouped steps pill skeleton */}
      <div class="flex items-center justify-between gap-2 rounded-xl border border-border/60 bg-card/60 px-3 py-2.5">
        <div class="flex items-center gap-2">
          <div class="h-4 w-4 rounded-full bg-zinc-800" />
          <div class="h-3 w-36 rounded bg-zinc-800" />
        </div>
        <div class="h-2.5 w-12 rounded bg-zinc-800/80" />
      </div>

      {/* Agent response bubble skeleton */}
      <div class="rounded-2xl rounded-bl-sm border border-border/70 bg-card/85 px-3.5 py-3.5 space-y-2.5">
        <div class="h-3 w-10/12 rounded bg-zinc-800" />
        <div class="h-3 w-full rounded bg-zinc-800/90" />
        <div class="h-3 w-4/5 rounded bg-zinc-800/80" />
        <div class="h-3 w-2/5 rounded bg-zinc-800/70" />
      </div>

      {/* Second user bubble skeleton */}
      <div class="flex justify-end">
        <div class="w-[56%] max-w-[240px] rounded-2xl rounded-br-sm border border-zinc-700/50 bg-zinc-800/70 px-3.5 py-3">
          <div class="h-3 w-5/6 rounded bg-zinc-700/80" />
        </div>
      </div>

      {/* Second agent response bubble skeleton */}
      <div class="rounded-2xl rounded-bl-sm border border-border/70 bg-card/85 px-3.5 py-3.5 space-y-2.5">
        <div class="h-3 w-11/12 rounded bg-zinc-800" />
        <div class="h-3 w-3/4 rounded bg-zinc-800/80" />
        <div class="h-3 w-1/2 rounded bg-zinc-800/70" />
      </div>
    </div>
  );
}

export function SessionChatView(props: {
  session: SessionSummary;
  timeline: TimelineItem[];
  approvals: PendingApproval[];
  queuedPrompts: QueuedPrompt[];
  linkedPrId: string | null;
  terminals: TerminalSummary[];
  loading: boolean;
  loadError: string | null;
  onRetryLoad: () => void;
  onBack: () => void;
  onSegmentChange?: (segment: ChatSegment) => void;
  onSessionUpdated?: (session: SessionSummary) => void;
  onPromoteToRoom?: () => Promise<void>;
  onDeleteSession: (opts?: { cleanupWorktree?: boolean }) => Promise<void>;
  onTerminalCreated: (term: TerminalSummary) => void;
  onError: (msg: string) => void;
}) {
  const platform = usePlatform();
  const [segment, setSegment] = createSignal<ChatSegment>("chat");
  const [metadataOpen, setMetadataOpen] = createSignal(false);
  const [actionsOpen, setActionsOpen] = createSignal(false);
  const [drawerDragProgress, setDrawerDragProgress] = createSignal<number | null>(null);
  const [drawerDragSettling, setDrawerDragSettling] = createSignal(false);
  const [modelPickerOpen, setModelPickerOpen] = createSignal(false);
  const [configBusyId, setConfigBusyId] = createSignal<string | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = createSignal(false);
  const [deleteWorktreeToo, setDeleteWorktreeToo] = createSignal(false);
  const [openStepsGroupId, setOpenStepsGroupId] = createSignal<string | null>(null);
  const [stepsExpandAll, setStepsExpandAll] = createSignal<{
    expanded: boolean;
    epoch: number;
  }>({ expanded: false, epoch: 0 });
  const [promptText, setPromptText] = createSignal("");
  const [pendingImages, setPendingImages] = createSignal<PreparedPromptImage[]>([]);
  const [attachingImages, setAttachingImages] = createSignal(false);
  const [lightboxUrl, setLightboxUrl] = createSignal<string | null>(null);
  const [sending, setSending] = createSignal(false);
  const [cancelling, setCancelling] = createSignal(false);
  const [queueBusy, setQueueBusy] = createSignal(false);
  const [actionBusy, setActionBusy] = createSignal(false);
  const [creatingTerm, setCreatingTerm] = createSignal(false);
  const [localTerminalId, setLocalTerminalId] = createSignal<string | null>(null);
  const [pinnedToBottom, setPinnedToBottom] = createSignal(true);
  const [diffMounted, setDiffMounted] = createSignal(false);
  const [diffRefreshTick, setDiffRefreshTick] = createSignal(0);
  const [termMounted, setTermMounted] = createSignal(false);
  const [copiedPath, setCopiedPath] = createSignal(false);

  function selectSegment(next: ChatSegment) {
    if (next === "diff") {
      if (diffMounted()) {
        setDiffRefreshTick((n) => n + 1);
      } else {
        setDiffMounted(true);
      }
    } else if (next === "term") {
      setTermMounted(true);
    }
    setSegment(next);
  }

  let rootEl: HTMLDivElement | undefined;
  let scrollEl: HTMLDivElement | undefined;
  let textareaEl: HTMLTextAreaElement | undefined;
  let fileInputEl: HTMLInputElement | undefined;
  let lastClientHeight = 0;
  let cancelDrawerSettle: (() => void) | undefined;

  const sessionId = createMemo(() => props.session.id);
  const sessionCwd = createMemo(() => props.session.cwd);
  const sessionUsage = createMemo(() => props.session.usage ?? null);
  const contextPercent = createMemo(() => contextUsagePercent(sessionUsage()));
  const configOptions = createMemo(() => props.session.config_options ?? []);
  const modelConfigOption = createMemo(
    () =>
      configOptions().find(
        (o) =>
          o.category?.toLowerCase() === "model" || o.id.toLowerCase() === "model",
      ) ?? null,
  );
  const thoughtLevelOption = createMemo(
    () =>
      configOptions().find(
        (o) =>
          o.category?.toLowerCase() === "thought_level" ||
          o.id.toLowerCase() === "thought_level",
      ) ?? null,
  );
  const activeModelName = createMemo(() => {
    const opt = modelConfigOption();
    if (opt) {
      const choice = opt.options.find((c) => c.value === opt.current_value);
      return choice?.name || opt.current_value;
    }
    return props.session.model ?? null;
  });
  const activeModelId = createMemo(() => {
    const opt = modelConfigOption();
    return opt ? opt.current_value : props.session.model ?? null;
  });
  const activeEffortName = createMemo(() => {
    const opt = thoughtLevelOption();
    if (opt) {
      const choice = opt.options.find((c) => c.value === opt.current_value);
      return choice?.name || opt.current_value;
    }
    return props.session.effort ?? null;
  });
  const hasTokenBreakdown = createMemo(() => {
    const u = sessionUsage();
    if (!u) return false;
    return (
      u.input_tokens != null ||
      u.output_tokens != null ||
      u.cached_read_tokens != null ||
      u.cached_write_tokens != null ||
      u.thought_tokens != null ||
      u.total_tokens != null
    );
  });

  async function handleCopyCwd() {
    try {
      await platform.copyText(props.session.cwd);
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1600);
    } catch {
      // Clipboard API may be unavailable on restricted origins
    }
  }
  const displayEntries = createMemo(() => groupTimelineItems(props.timeline));
  const openStepsGroup = createMemo<ActivityGroupEntry | null>(() => {
    const gid = openStepsGroupId();
    if (!gid) return null;
    for (const entry of displayEntries()) {
      if (entry.type === "activity_group" && entry.id === gid) {
        return entry;
      }
    }
    return null;
  });
  const isTurnActive = createMemo(
    () =>
      props.session.status === "running" ||
      props.session.status === "waiting_approval" ||
      props.session.status === "starting",
  );
  const canStop = createMemo(
    () => props.session.status === "running" || props.session.status === "waiting_approval",
  );
  const hasDraft = createMemo(
    () => promptText().trim().length > 0 || pendingImages().length > 0,
  );

  const activeTerminalId = createMemo(() => {
    if (localTerminalId()) return localTerminalId();
    if (props.session.terminal_id) return props.session.terminal_id;
    const matched = props.terminals.find((t) => t.session_id === sessionId());
    return matched?.id ?? null;
  });

  // Reset local state only when switching to a different session ID
  // (Solid 2.0 createEffect re-runs whenever props.session is replaced on refresh/WS update
  // unless derived through a deduplicating memo).
  let lastResetSessionId: string | undefined;
  createEffect(
    () => sessionId(),
    (sid) => {
      if (sid === lastResetSessionId) return;
      lastResetSessionId = sid;
      setLocalTerminalId(null);
      setSegment("chat");
      setDiffMounted(false);
      setDiffRefreshTick(0);
      setTermMounted(false);
      setPinnedToBottom(true);
      setPendingImages([]);
      setLightboxUrl(null);
      setOpenStepsGroupId(null);
      setMetadataOpen(false);
      setActionsOpen(false);
      cancelDrawerSettle?.();
      setDrawerDragProgress(null);
      setDrawerDragSettling(false);
      setModelPickerOpen(false);
      setConfigBusyId(null);
      setDeleteConfirmOpen(false);
      setDeleteWorktreeToo(false);
      queueMicrotask(() => scrollToBottom(false));
    },
  );

  // Interactive right-to-left swipe anywhere on the session view to pull open the right-side Actions drawer
  onSettled(() => {
    const el = rootEl;
    if (!el) return;

    let tracking = false;
    let axis: SwipeAxisDecision = "pending";
    let startX = 0;
    let startY = 0;
    let currentOffset = 0;
    let lastX = 0;
    let lastTime = 0;
    let velocity = 0;
    let animating = false;
    let settleTimer: number | null = null;

    const clearSettleTimer = () => {
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
        settleTimer = null;
      }
    };

    cancelDrawerSettle = () => {
      clearSettleTimer();
      animating = false;
      tracking = false;
      axis = "pending";
      setDrawerDragSettling(false);
      setDrawerDragProgress(null);
    };

    const getDrawerWidth = () => {
      const vw = Math.max(el.clientWidth, window.innerWidth, 1);
      return Math.min(vw * 0.86, 340);
    };

    const onTouchStart = (e: TouchEvent) => {
      if (
        animating ||
        actionsOpen() ||
        metadataOpen() ||
        deleteConfirmOpen() ||
        openStepsGroupId() !== null ||
        lightboxUrl() !== null
      ) {
        return;
      }
      if (e.touches.length !== 1) {
        tracking = false;
        return;
      }
      if (hasOpenModalOrBlocker()) return;

      const touch = e.touches[0]!;
      const x = touch.clientX;
      const y = touch.clientY;
      const vw = Math.max(el.clientWidth, window.innerWidth, 1);

      if (shouldYieldToRightDrawerTarget(e.target, el, x, vw)) return;

      tracking = true;
      axis = "pending";
      startX = x;
      startY = y;
      currentOffset = 0;
      lastX = x;
      lastTime = performance.now();
      velocity = 0;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!tracking || animating || e.touches.length !== 1) return;

      const touch = e.touches[0]!;
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;

      if (axis === "pending") {
        const decision = decideRightDrawerOpenAxis(dx, dy);
        if (decision === "pending") return;
        axis = decision;
        if (axis === "vertical") {
          tracking = false;
          return;
        }
        // Locked into right-to-left drawer pull; dismiss virtual keyboard cleanly
        if (
          document.activeElement instanceof HTMLElement &&
          (document.activeElement.tagName === "TEXTAREA" ||
            document.activeElement.tagName === "INPUT")
        ) {
          document.activeElement.blur();
        }
      }

      if (axis === "horizontal") {
        if (e.cancelable) e.preventDefault();
        const now = performance.now();
        const dt = now - lastTime;
        if (dt > 0) {
          const instantV = -(touch.clientX - lastX) / dt;
          velocity = velocity * 0.35 + instantV * 0.65;
          lastX = touch.clientX;
          lastTime = now;
        }
        const drawerWidth = getDrawerWidth();
        currentOffset = Math.max(0, Math.min(drawerWidth, -dx));
        setDrawerDragSettling(false);
        setDrawerDragProgress(currentOffset / drawerWidth);
      }
    };

    const finishGesture = (cancelled: boolean) => {
      if (!tracking) return;
      tracking = false;

      if (axis !== "horizontal") {
        axis = "pending";
        return;
      }
      axis = "pending";

      const drawerWidth = getDrawerWidth();
      const complete = shouldCompleteDrawerSwipe({
        offsetX: currentOffset,
        drawerWidth,
        velocityPxPerMs: velocity,
        cancelled,
      });

      animating = true;
      setDrawerDragSettling(true);
      clearSettleTimer();

      if (complete) {
        setDrawerDragProgress(1);
        setActionsOpen(true);
        settleTimer = window.setTimeout(() => {
          settleTimer = null;
          animating = false;
          setDrawerDragSettling(false);
          setDrawerDragProgress(null);
        }, 210);
      } else {
        setDrawerDragProgress(0);
        settleTimer = window.setTimeout(() => {
          settleTimer = null;
          animating = false;
          setDrawerDragSettling(false);
          setDrawerDragProgress(null);
        }, 200);
      }
    };

    const onTouchEnd = () => finishGesture(false);
    const onTouchCancel = () => finishGesture(true);

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchCancel, { passive: true });

    return () => {
      cancelDrawerSettle = undefined;
      clearSettleTimer();
      setDrawerDragSettling(false);
      setDrawerDragProgress(null);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchCancel);
    };
  });

  // Sync active segment to parent (for coordinating outer SwipeBackView) and lazy-mount tabs
  createEffect(
    () => segment(),
    (seg) => {
      if (seg === "diff") setDiffMounted(true);
      if (seg === "term") setTermMounted(true);
      props.onSegmentChange?.(seg);
    },
  );

  // Smart auto-scroll when timeline grows or last message streams
  const timelineScrollSig = createMemo(() => {
    const items = props.timeline;
    const last = items[items.length - 1];
    const lastLen =
      last && (last.type === "agent_message" || last.type === "agent_thought" || last.type === "user_message")
        ? last.text.length
        : 0;
    return `${items.length}:${lastLen}:${props.approvals.length}`;
  });

  createEffect(
    () => ({ sig: timelineScrollSig(), seg: segment() }),
    ({ seg }) => {
      if (seg !== "chat") return;
      if (pinnedToBottom()) {
        queueMicrotask(() => scrollToBottom(false));
      }
    },
  );

  // Keep chat anchored to bottom when container resizes (e.g. mobile keyboard open/close)
  createEffect(
    () => ({ seg: segment(), sid: sessionId() }),
    ({ seg }) => {
      if (seg !== "chat" || !scrollEl) return;
      const el = scrollEl;
      lastClientHeight = el.clientHeight;
      if (pinnedToBottom()) {
        el.scrollTop = el.scrollHeight;
      }
      if (typeof ResizeObserver === "undefined") return;
      const ro = new ResizeObserver(() => {
        const nextH = el.clientHeight;
        if (nextH !== lastClientHeight) {
          lastClientHeight = nextH;
          if (pinnedToBottom()) {
            el.scrollTop = el.scrollHeight;
          }
        }
      });
      ro.observe(el);
      return () => ro.disconnect();
    },
  );

  function scrollToBottom(smooth = true) {
    if (!scrollEl) return;
    scrollEl.scrollTo({
      top: scrollEl.scrollHeight,
      behavior: smooth ? "smooth" : "auto",
    });
    setPinnedToBottom(true);
  }

  function handleScroll() {
    if (!scrollEl) return;
    if (lastClientHeight > 0 && scrollEl.clientHeight !== lastClientHeight) {
      if (pinnedToBottom()) {
        scrollEl.scrollTop = scrollEl.scrollHeight;
      }
      lastClientHeight = scrollEl.clientHeight;
      return;
    }
    const distance = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
    setPinnedToBottom(distance < 72);
  }

  function autoResizeTextarea() {
    if (!textareaEl) return;
    textareaEl.style.height = "auto";
    textareaEl.style.height = `${Math.min(textareaEl.scrollHeight, 132)}px`;
  }

  const MAX_PENDING_IMAGES = 8;

  async function addImageFiles(files: File[]) {
    if (files.length === 0) return;
    const currentCount = pendingImages().length;
    const available = MAX_PENDING_IMAGES - currentCount;
    if (available <= 0) {
      props.onError(`Maximum ${MAX_PENDING_IMAGES} images per message.`);
      return;
    }
    const batch = files.slice(0, available);
    setAttachingImages(true);
    try {
      const prepared: PreparedPromptImage[] = [];
      for (const file of batch) {
        prepared.push(await prepareImageForPrompt(file));
      }
      setPendingImages((prev) => [...prev, ...prepared]);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : "Failed to attach image");
    } finally {
      setAttachingImages(false);
    }
  }

  async function handleFilesSelected(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const files = input.files ? Array.from(input.files) : [];
    input.value = "";
    await addImageFiles(files);
  }

  function handlePaste(e: ClipboardEvent) {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imageFiles: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) imageFiles.push(file);
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      void addImageFiles(imageFiles);
    }
  }

  function removePendingImage(id: string) {
    setPendingImages((prev) => prev.filter((img) => img.id !== id));
  }

  async function handleSend() {
    const text = promptText().trim();
    const images = pendingImages();
    if ((!text && images.length === 0) || sending() || attachingImages()) return;
    setSending(true);
    try {
      setPromptText("");
      setPendingImages([]);
      if (textareaEl) textareaEl.style.height = "auto";
      setPinnedToBottom(true);
      await api.sendPrompt(props.session.id, {
        text,
        images: images.map(({ data_b64, mime_type, name }) => ({ data_b64, mime_type, name })),
      });
      queueMicrotask(() => scrollToBottom(true));
    } catch (err) {
      setPromptText(text);
      setPendingImages(images);
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  async function handleCancelTurn() {
    setCancelling(true);
    try {
      await api.cancelTurn(props.session.id);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setCancelling(false);
    }
  }

  async function handleRemoveQueued(queueId: string) {
    setQueueBusy(true);
    try {
      await api.removeQueuedPrompt(props.session.id, queueId);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setQueueBusy(false);
    }
  }

  async function handleEditQueued(item: QueuedPrompt) {
    setQueueBusy(true);
    try {
      await api.removeQueuedPrompt(props.session.id, item.id);
      setPromptText((prev) => {
        const existing = prev.trim();
        if (!existing) return item.text;
        if (!item.text.trim()) return prev;
        return `${item.text}\n${prev}`;
      });
      if (item.images && item.images.length > 0) {
        const restored: PreparedPromptImage[] = item.images.map((img, idx) => ({
          ...img,
          id: `restored-${item.id}-${idx}-${Date.now()}`,
          previewUrl: promptImageDataUrl(img),
        }));
        setPendingImages((prev) => [...restored, ...prev].slice(0, MAX_PENDING_IMAGES));
      }
      queueMicrotask(() => {
        autoResizeTextarea();
        textareaEl?.focus();
      });
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setQueueBusy(false);
    }
  }

  async function handleClearQueue() {
    setQueueBusy(true);
    try {
      await api.clearPromptQueue(props.session.id);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setQueueBusy(false);
    }
  }

  async function handleDrainQueue() {
    setQueueBusy(true);
    try {
      await api.drainPromptQueue(props.session.id);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setQueueBusy(false);
    }
  }

  async function handleResolveApproval(requestId: string, optionId: string | null) {
    try {
      await api.resolveApproval(props.session.id, requestId, { option_id: optionId });
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSelectConfigOption(
    configId: string,
    value: string,
    opts?: { closeModelPicker?: boolean },
  ) {
    if (configBusyId()) return;
    setConfigBusyId(configId);
    try {
      const updated = await api.setSessionConfigOption(props.session.id, {
        config_id: configId,
        value,
      });
      props.onSessionUpdated?.(updated);
      if (opts?.closeModelPicker) {
        setModelPickerOpen(false);
      }
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setConfigBusyId(null);
    }
  }

  async function handlePermissionMode(mode: PermissionMode) {
    setActionBusy(true);
    try {
      await api.setPermissionMode(props.session.id, { permission_mode: mode });
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  async function handleTogglePause() {
    setActionBusy(true);
    try {
      await api.pauseSession(props.session.id, !props.session.paused);
      setMetadataOpen(false);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  async function handleCleanupWorktree() {
    setActionBusy(true);
    try {
      await api.cleanupWorktree(props.session.id);
      setMetadataOpen(false);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  function openDeleteConfirm() {
    setActionsOpen(false);
    setMetadataOpen(false);
    setDeleteWorktreeToo(false);
    setDeleteConfirmOpen(true);
  }

  async function handleConfirmDeleteSession() {
    setActionBusy(true);
    try {
      await props.onDeleteSession({
        cleanupWorktree: Boolean(props.session.worktree_path && deleteWorktreeToo()),
      });
      setDeleteConfirmOpen(false);
    } catch {
      // Error banner is handled by parent
    } finally {
      setActionBusy(false);
    }
  }

  async function handleCreateShell() {
    setCreatingTerm(true);
    try {
      const term = await api.createTerminal({
        cwd: props.session.cwd,
        session_id: props.session.id,
        title: `${folderName(props.session.cwd)} shell`,
      });
      setLocalTerminalId(term.id);
      props.onTerminalCreated(term);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingTerm(false);
    }
  }

  return (
    <div ref={rootEl} class="flex h-full min-h-0 flex-col bg-background">
      {/* Sticky Compact Header */}
      <header class="safe-top border-b border-border bg-card shrink-0">
        <div class="flex items-center gap-2 px-2.5 py-2">
          <button
            type="button"
            onClick={() => {
              if (segment() !== "chat") {
                selectSegment("chat");
              } else {
                props.onBack();
              }
            }}
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-secondary text-base text-foreground active:bg-accent cursor-pointer touch-manipulation"
            aria-label={segment() === "chat" ? "Back to sessions" : "Back to chat"}
          >
            ←
          </button>

          <button
            type="button"
            onClick={() => setMetadataOpen(true)}
            aria-label="Open session metadata, model settings, and actions"
            data-session-title-trigger="true"
            class="group min-w-0 flex-1 rounded-lg px-1.5 py-0.5 text-left transition-colors active:bg-accent/70 cursor-pointer touch-manipulation"
          >
            <div class="flex items-center gap-1.5 min-w-0">
              <span
                class={`h-2 w-2 shrink-0 rounded-full ${statusDotClass(props.session.status)}`}
              />
              <h1 class="truncate text-sm font-semibold text-foreground">
                {props.session.title || folderName(props.session.cwd)}
              </h1>
              <span
                class="shrink-0 text-[10px] text-muted-foreground transition-colors group-active:text-foreground"
                aria-hidden="true"
              >
                ▾
              </span>
            </div>
            <div class="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground min-w-0">
              <span class="font-mono text-zinc-300 shrink-0">
                {agentShortName(props.session.agent)}
              </span>
              <span class="shrink-0">·</span>
              <span class="shrink-0">{props.session.status}</span>
              <Show when={activeModelName()}>
                {(model) => (
                  <>
                    <span class="shrink-0">·</span>
                    <span class="truncate text-zinc-300" data-header-model="true">
                      {model()}
                      <Show when={activeEffortName()}>
                        {(eff) => <> ({eff()})</>}
                      </Show>
                    </span>
                  </>
                )}
              </Show>
              <Show when={props.session.paused}>
                <Badge variant="warning">paused</Badge>
              </Show>
            </div>
          </button>

          <DrawerTriggerButton
            percent={contextPercent()}
            onClick={() => setActionsOpen(true)}
          />
        </div>

        {/* Contextual sub-view bar (only shown while inspecting Diff or Terminal) */}
        <Show when={segment() !== "chat"}>
          <div
            data-subview-banner={segment()}
            class="flex items-center justify-between gap-2 border-t border-border/60 bg-background/80 px-3 py-1.5"
          >
            <div class="flex items-center gap-1.5 text-xs font-medium text-zinc-200">
              <span class="font-mono text-[11px] text-emerald-400">
                {segment() === "diff" ? "±" : ">_"}
              </span>
              <span>{segment() === "diff" ? "Diff" : "Terminal"}</span>
            </div>
            <button
              type="button"
              data-back-to-chat="true"
              onClick={() => selectSegment("chat")}
              class="rounded-md border border-border bg-secondary px-2.5 py-1 text-[11px] font-semibold text-foreground active:bg-accent cursor-pointer touch-manipulation"
            >
              Back to Chat
            </button>
          </div>
        </Show>
      </header>

      {/* Main Content Area (Chat primary; Diff and Terminal opened from right drawer) */}
      <div class="relative flex flex-1 min-h-0 min-w-0 flex-col overflow-hidden">
        {/* CHAT PANEL */}
        <div
          data-segment-panel="chat"
          aria-hidden={segment() !== "chat" ? "true" : undefined}
          class={
            segment() === "chat"
              ? "relative flex flex-1 h-full w-full min-h-0 min-w-0 max-w-full flex-col overflow-hidden"
              : "hidden"
          }
        >
          <div class="relative flex flex-1 min-h-0 min-w-0 flex-col">
            <div
              ref={scrollEl}
              onScroll={handleScroll}
              class="flex-1 min-h-0 overflow-y-auto scroll-touch px-3 py-3 space-y-3"
            >
              <Show when={props.loadError || props.session.status === "error"}>
                <div class="rounded-xl border border-red-500/40 bg-red-950/35 p-3 space-y-2">
                  <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0">
                      <div class="text-xs font-semibold text-red-300">
                        {props.loadError ? "Failed to load session" : "Session is in an error state"}
                      </div>
                      <div class="mt-0.5 text-xs text-red-200/90 whitespace-pre-wrap break-words">
                        {props.loadError ||
                          props.session.last_error ||
                          "This session encountered an error and may no longer be usable."}
                      </div>
                    </div>
                  </div>
                  <div class="flex flex-wrap gap-2">
                    <Show when={props.loadError}>
                      <UiButton
                        variant="secondary"
                        size="sm"
                        onClick={() => props.onRetryLoad()}
                      >
                        Retry
                      </UiButton>
                    </Show>
                    <UiButton
                      variant="destructive"
                      size="sm"
                      disabled={actionBusy()}
                      onClick={openDeleteConfirm}
                    >
                      Delete Session
                    </UiButton>
                  </div>
                </div>
              </Show>

              <Show
                when={displayEntries().length > 0}
                fallback={
                  <Show
                    when={!props.loading}
                    fallback={<ChatTimelineSkeleton />}
                  >
                    <Show when={!props.loadError}>
                      <div class="flex flex-col items-center justify-center gap-2 py-12 text-center">
                        <div class="rounded-full border border-border bg-card px-3 py-1 font-mono text-xs text-emerald-400">
                          {agentShortName(props.session.agent)} · {permissionModeLabel(props.session.permission_mode)}
                        </div>
                        <div class="text-sm font-medium text-foreground">Ready for your prompt</div>
                        <div class="max-w-xs font-mono text-[11px] text-muted-foreground break-all">
                          {props.session.cwd}
                        </div>
                      </div>
                    </Show>
                  </Show>
                }
              >
                <For each={displayEntries()} keyed={(entry) => entry.id}>
                  {(entry, idx) => (
                    <Switch>
                      <Match when={entry().type === "activity_group"}>
                        {(() => {
                          const group = () => entry() as ActivityGroupEntry;
                          const isLastEntry = () => idx() === displayEntries().length - 1;
                          return (
                            <ActivityGroupPill
                              group={group()}
                              isLiveRunning={
                                isLastEntry() && props.session.status === "running"
                              }
                              onOpen={() => {
                                setStepsExpandAll({ expanded: false, epoch: 0 });
                                setOpenStepsGroupId(group().id);
                              }}
                            />
                          );
                        })()}
                      </Match>

                      <Match when={entry().type === "item"}>
                        {(() => {
                          const item = () =>
                            (entry() as Extract<typeof entry extends () => infer T ? T : never, { type: "item" }>).item;
                          return (
                            <Switch>
                              <Match when={item().type === "user_message"}>
                                {(() => {
                                  const msg = () =>
                                    item() as Extract<TimelineItem, { type: "user_message" }>;
                                  return (
                                    <div class="flex justify-end">
                                      <div class="max-w-[88%] rounded-2xl rounded-br-sm bg-zinc-800 border border-zinc-700/80 px-3.5 py-2.5 text-[14px] leading-relaxed text-foreground space-y-2">
                                        <Show when={msg().images && msg().images!.length > 0}>
                                          <div class="flex flex-wrap gap-1.5">
                                            <For each={msg().images ?? []}>
                                              {(img) => {
                                                const src = () => promptImageDataUrl(img);
                                                return (
                                                  <button
                                                    type="button"
                                                    onClick={() => setLightboxUrl(src())}
                                                    class="overflow-hidden rounded-lg border border-zinc-600/80 bg-background active:opacity-80"
                                                    aria-label="View attached image"
                                                  >
                                                    <img
                                                      src={src()}
                                                      alt={img.name ?? "Attached screenshot"}
                                                      class="max-h-48 max-w-[220px] object-cover block"
                                                    />
                                                  </button>
                                                );
                                              }}
                                            </For>
                                          </div>
                                        </Show>
                                        <Show when={msg().text.trim().length > 0}>
                                          <div class="whitespace-pre-wrap break-words">
                                            {msg().text}
                                          </div>
                                        </Show>
                                      </div>
                                    </div>
                                  );
                                })()}
                              </Match>

                              <Match when={item().type === "agent_message"}>
                                <div class="rounded-2xl rounded-bl-sm border border-border/80 bg-card px-3.5 py-3">
                                  <MarkdownText
                                    text={
                                      (
                                        item() as Extract<
                                          TimelineItem,
                                          { type: "agent_message" }
                                        >
                                      ).text
                                    }
                                  />
                                </div>
                              </Match>

                              <Match when={item().type === "permission_request"}>
                                {(() => {
                                  const perm = () =>
                                    item() as Extract<
                                      TimelineItem,
                                      { type: "permission_request" }
                                    >;
                                  return (
                                    <div class="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/50 px-3 py-1.5 text-xs">
                                      <span class="truncate text-muted-foreground">
                                        Permission: {perm().title}
                                      </span>
                                      <Badge
                                        variant={
                                          perm().resolved_option_id
                                            ? "success"
                                            : perm().cancelled
                                              ? "destructive"
                                              : "warning"
                                        }
                                      >
                                        {perm().resolved_option_id
                                          ? "allowed"
                                          : perm().cancelled
                                            ? "denied"
                                            : "pending"}
                                      </Badge>
                                    </div>
                                  );
                                })()}
                              </Match>

                              <Match when={item().type === "turn_finished"}>
                                {(() => {
                                  const done = () =>
                                    item() as Extract<
                                      TimelineItem,
                                      { type: "turn_finished" }
                                    >;
                                  return (
                                    <div class="flex items-center justify-center gap-2 py-1 text-[11px] text-muted-foreground">
                                      <span class="h-px flex-1 bg-border/60" />
                                      <span>
                                        Turn done ({done().stop_reason}) ·{" "}
                                        {formatTimeShort(done().ts_ms)}
                                      </span>
                                      <span class="h-px flex-1 bg-border/60" />
                                    </div>
                                  );
                                })()}
                              </Match>

                              <Match when={item().type === "error"}>
                                <div class="rounded-xl border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300 whitespace-pre-wrap break-words">
                                  {(item() as Extract<TimelineItem, { type: "error" }>).message}
                                </div>
                              </Match>
                            </Switch>
                          );
                        })()}
                      </Match>
                    </Switch>
                  )}
                </For>
              </Show>

              <Show when={props.session.status === "running"}>
                <div class="flex items-center gap-2 px-1 text-xs text-sky-400">
                  <span class="h-2 w-2 rounded-full bg-sky-400 animate-ping" />
                  <span>Agent is working…</span>
                </div>
              </Show>
            </div>

            {/* Floating "↓ Latest" button when user scrolled up */}
            <Show when={!pinnedToBottom()}>
              <button
                type="button"
                onClick={() => scrollToBottom(true)}
                class="absolute bottom-3 right-3 z-20 rounded-full border border-border bg-card/95 px-3 py-1.5 text-xs font-semibold text-foreground shadow-lg active:bg-accent"
              >
                ↓ Latest
              </button>
            </Show>
          </div>

          {/* Sticky Inline Approvals right above composer */}
          <Show when={props.approvals.length > 0}>
            <div class="max-h-60 overflow-y-auto scroll-touch space-y-2 border-t border-amber-500/30 bg-background/95 px-3 py-2 shrink-0">
              <For each={props.approvals} keyed={(a) => a.request_id}>
                {(approval) => (
                  <InlineApprovalCard
                    approval={approval()}
                    onResolve={handleResolveApproval}
                  />
                )}
              </For>
            </div>
          </Show>

          {/* Queued Follow-Up Prompts Tray */}
          <Show when={props.queuedPrompts.length > 0}>
            <div class="max-h-40 overflow-y-auto scroll-touch border-t border-sky-500/25 bg-background/95 px-2.5 py-2 space-y-1.5 shrink-0">
              <div class="flex items-center justify-between gap-2 px-0.5">
                <div class="flex items-center gap-1.5 text-[11px] font-medium text-sky-300">
                  <span class="h-1.5 w-1.5 rounded-full bg-sky-400" />
                  <span>
                    {isTurnActive()
                      ? `Queued (${props.queuedPrompts.length})`
                      : `Queue paused (${props.queuedPrompts.length})`}
                  </span>
                </div>
                <div class="flex items-center gap-1.5">
                  <Show when={!isTurnActive()}>
                    <button
                      type="button"
                      disabled={queueBusy()}
                      onClick={() => void handleDrainQueue()}
                      class="rounded-md border border-sky-500/35 bg-sky-500/15 px-2 py-0.5 text-[11px] font-semibold text-sky-200 active:bg-sky-500/25 disabled:opacity-45"
                    >
                      ▶ Run next
                    </button>
                  </Show>
                  <button
                    type="button"
                    disabled={queueBusy()}
                    onClick={() => void handleClearQueue()}
                    class="rounded-md border border-border bg-card px-2 py-0.5 text-[11px] text-muted-foreground active:bg-accent active:text-foreground disabled:opacity-45"
                  >
                    Clear
                  </button>
                </div>
              </div>

              <div class="space-y-1">
                <For each={props.queuedPrompts} keyed={(q) => q.id}>
                  {(item, idx) => (
                    <div class="flex items-center gap-2 rounded-xl border border-border/80 bg-card px-2.5 py-1.5">
                      <span class="font-mono text-[10px] font-semibold text-sky-400/90 shrink-0">
                        #{idx() + 1}
                      </span>
                      <div class="min-w-0 flex-1">
                        <div class="line-clamp-2 text-xs leading-snug text-zinc-200 break-words">
                          {item().text.trim() || "(image attachment)"}
                        </div>
                        <Show when={(item().images?.length ?? 0) > 0}>
                          <div class="mt-0.5 text-[10px] text-muted-foreground">
                            🖼 {item().images!.length} image{item().images!.length === 1 ? "" : "s"}
                          </div>
                        </Show>
                      </div>
                      <div class="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={queueBusy()}
                          onClick={() => void handleEditQueued(item())}
                          class="flex h-7 w-7 items-center justify-center rounded-lg border border-border/80 bg-background text-xs text-muted-foreground active:bg-accent active:text-foreground disabled:opacity-45"
                          aria-label="Edit queued prompt"
                          title="Move back to input to edit"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          disabled={queueBusy()}
                          onClick={() => void handleRemoveQueued(item().id)}
                          class="flex h-7 w-7 items-center justify-center rounded-lg border border-border/80 bg-background text-xs text-muted-foreground active:bg-red-950/70 active:text-red-300 disabled:opacity-45"
                          aria-label="Remove queued prompt"
                          title="Remove from queue"
                        >
                          ✕
                        </button>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </div>
          </Show>

          {/* Touch-Friendly Composer */}
          <div class="border-t border-border bg-card px-2.5 pt-2 safe-bottom-composer shrink-0 space-y-2">
            <Show when={pendingImages().length > 0}>
              <div class="flex items-center gap-2 overflow-x-auto no-scrollbar pb-0.5">
                <For each={pendingImages()} keyed={(img) => img.id}>
                  {(img) => (
                    <div class="relative shrink-0">
                      <button
                        type="button"
                        onClick={() => setLightboxUrl(img().previewUrl)}
                        class="block h-16 w-16 overflow-hidden rounded-lg border border-border bg-background"
                        aria-label="Preview image"
                      >
                        <img
                          src={img().previewUrl}
                          alt={img().name ?? "Attachment preview"}
                          class="h-full w-full object-cover"
                        />
                      </button>
                      <button
                        type="button"
                        onClick={() => removePendingImage(img().id)}
                        class="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full border border-border bg-zinc-900 text-[10px] font-bold text-zinc-100 shadow-sm active:bg-zinc-700"
                        aria-label="Remove image"
                      >
                        ✕
                      </button>
                    </div>
                  )}
                </For>
              </div>
            </Show>

            <input
              ref={fileInputEl}
              type="file"
              accept="image/*"
              multiple
              onChange={handleFilesSelected}
              class="hidden"
            />

            <div class="flex items-end gap-2 min-w-0">
              <button
                type="button"
                disabled={sending() || attachingImages() || pendingImages().length >= MAX_PENDING_IMAGES}
                onClick={() => fileInputEl?.click()}
                class="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-input bg-background text-muted-foreground active:bg-accent active:text-foreground disabled:opacity-45"
                aria-label="Attach image"
                title="Attach image or screenshot"
              >
                <Show
                  when={!attachingImages()}
                  fallback={<span class="text-xs font-mono">…</span>}
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    class="h-5 w-5"
                    aria-hidden="true"
                  >
                    <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                    <circle cx="8.5" cy="8.5" r="1.5" />
                    <polyline points="21 15 16 10 5 21" />
                  </svg>
                </Show>
              </button>

              <textarea
                ref={textareaEl}
                rows={1}
                value={promptText()}
                onFocus={() => {
                  if (pinnedToBottom()) {
                    queueMicrotask(() => scrollToBottom(false));
                  }
                }}
                onPaste={handlePaste}
                onInput={(e) => {
                  setPromptText(e.currentTarget.value);
                  autoResizeTextarea();
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
                placeholder={`Message ${agentShortName(props.session.agent)}…`}
                class="flex-1 min-w-0 max-h-36 resize-none rounded-xl border border-input bg-background px-3 py-2.5 text-[16px] leading-snug text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
              />

              <Show
                when={canStop()}
                fallback={
                  <UiButton
                    size="md"
                    class="h-11 px-4 rounded-xl"
                    disabled={sending() || attachingImages() || !hasDraft()}
                    onClick={handleSend}
                  >
                    {sending() ? "…" : isTurnActive() ? "Queue" : "Send"}
                  </UiButton>
                }
              >
                <div class="flex items-center gap-1.5 shrink-0">
                  <UiButton
                    size="md"
                    class="h-11 px-3 rounded-xl"
                    disabled={sending() || attachingImages() || !hasDraft()}
                    onClick={handleSend}
                  >
                    {sending() ? "…" : "Queue"}
                  </UiButton>
                  <button
                    type="button"
                    disabled={cancelling()}
                    onClick={handleCancelTurn}
                    class="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-destructive text-destructive-foreground active:bg-red-600 disabled:opacity-45"
                    aria-label="Stop current turn"
                    title="Stop current turn"
                  >
                    <Show
                      when={!cancelling()}
                      fallback={<span class="text-xs font-mono">…</span>}
                    >
                      <span class="block h-3.5 w-3.5 rounded-[3px] bg-current" aria-hidden="true" />
                    </Show>
                  </button>
                </div>
              </Show>
            </div>
          </div>
        </div>

        {/* DIFF PANEL (lazy mounted on first visit, kept mounted for instant re-entry) */}
        <div
          data-segment-panel="diff"
          aria-hidden={segment() !== "diff" ? "true" : undefined}
          class={
            segment() === "diff"
              ? "relative flex flex-1 h-full w-full min-h-0 min-w-0 max-w-full flex-col overflow-hidden"
              : "hidden"
          }
        >
          <Show when={diffMounted()}>
            <MobileDiffViewer
              sessionId={sessionId()}
              cwd={sessionCwd()}
              prId={props.linkedPrId}
              refreshTrigger={diffRefreshTick()}
              onError={props.onError}
            />
          </Show>
        </div>

        {/* TERM PANEL (lazy mounted on first visit, kept mounted so PTY stays alive) */}
        <div
          data-segment-panel="term"
          aria-hidden={segment() !== "term" ? "true" : undefined}
          class={
            segment() === "term"
              ? "relative flex flex-1 h-full w-full min-h-0 min-w-0 max-w-full flex-col overflow-hidden"
              : "hidden"
          }
        >
          <Show when={termMounted()}>
            <Show
              when={activeTerminalId()}
              fallback={
                <div class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                  <div class="text-sm font-semibold text-foreground">No Shell Attached</div>
                  <div class="max-w-xs text-xs text-muted-foreground">
                    Start an interactive shell inside{" "}
                    <span class="font-mono text-zinc-300">{folderName(props.session.cwd)}</span> to
                    run tests, inspect logs, or use git.
                  </div>
                  <UiButton size="lg" disabled={creatingTerm()} onClick={handleCreateShell}>
                    {creatingTerm() ? "Opening Shell…" : "+ Open Shell Here"}
                  </UiButton>
                </div>
              }
            >
              {(tid) => <MobileTerminalPane terminalId={tid()} />}
            </Show>
          </Show>
        </div>
      </div>

      {/* Fullscreen Image Lightbox */}
      <Show when={lightboxUrl()}>
        {(url) => (
          <div
            data-swipe-block="true"
            onClick={() => setLightboxUrl(null)}
            class="fixed inset-0 z-50 flex items-center justify-center bg-black/92 p-4 safe-top safe-bottom"
          >
            <button
              type="button"
              onClick={() => setLightboxUrl(null)}
              class="absolute right-4 top-4 safe-top flex h-10 w-10 items-center justify-center rounded-full bg-zinc-900/90 border border-border text-base text-foreground active:bg-accent"
              aria-label="Close image preview"
            >
              ✕
            </button>
            <img
              src={url()}
              alt="Full size attachment"
              onClick={(e) => e.stopPropagation()}
              class="max-h-full max-w-full rounded-xl object-contain"
            />
          </div>
        )}
      </Show>

      {/* Session Metadata & Model Sheet (opened by tapping the header title) */}
      <BottomSheet
        open={metadataOpen()}
        onOpenChange={(open) => {
          setMetadataOpen(open);
          if (!open) setModelPickerOpen(false);
        }}
        title={props.session.title || folderName(props.session.cwd)}
        description={`${agentShortName(props.session.agent)} · ${props.session.status}`}
        tall
      >
        <div class="space-y-4 pb-2" data-session-metadata-sheet="true">
          {/* AI Model & Thinking Level */}
          <div class="rounded-xl border border-border bg-background p-3 space-y-3">
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0">
                <div class="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                  AI Model
                </div>
                <div
                  class="mt-0.5 text-sm font-semibold text-foreground break-words"
                  data-active-model-name="true"
                >
                  {activeModelName() ?? "Default (agent-managed)"}
                </div>
                <Show
                  when={
                    activeModelId() &&
                    activeModelId() !== activeModelName()
                  }
                >
                  {(mid) => (
                    <div class="mt-0.5 font-mono text-[11px] text-muted-foreground truncate">
                      {mid()}
                    </div>
                  )}
                </Show>
              </div>
              <Show when={(modelConfigOption()?.options.length ?? 0) > 1}>
                <button
                  type="button"
                  disabled={configBusyId() !== null}
                  onClick={() => setModelPickerOpen((v) => !v)}
                  data-toggle-model-picker="true"
                  class="shrink-0 rounded-lg border border-border bg-secondary px-2.5 py-1.5 text-xs font-semibold text-foreground transition-colors active:bg-accent disabled:opacity-45 cursor-pointer touch-manipulation"
                >
                  {configBusyId() === modelConfigOption()?.id
                    ? "Switching…"
                    : modelPickerOpen()
                      ? "Done"
                      : "Change"}
                </button>
              </Show>
            </div>

            <Show when={modelPickerOpen() && modelConfigOption()}>
              {(opt) => (
                <div
                  class="max-h-60 overflow-y-auto scroll-touch space-y-1.5 border-t border-border/70 pt-2.5"
                  data-model-picker-list="true"
                >
                  <For each={opt().options} keyed={(c) => c.value}>
                    {(choice) => {
                      const isSelected = () => opt().current_value === choice().value;
                      return (
                        <button
                          type="button"
                          disabled={configBusyId() !== null}
                          data-model-option={choice().value}
                          onClick={() => {
                            if (isSelected()) {
                              setModelPickerOpen(false);
                              return;
                            }
                            void handleSelectConfigOption(opt().id, choice().value, {
                              closeModelPicker: true,
                            });
                          }}
                          class={[
                            "flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition-colors cursor-pointer touch-manipulation disabled:opacity-50",
                            isSelected()
                              ? "border-emerald-500/50 bg-emerald-500/10 text-foreground"
                              : "border-border/70 bg-card/60 text-foreground active:bg-accent",
                          ].join(" ")}
                        >
                          <div class="min-w-0">
                            <div class="truncate text-xs font-semibold">
                              {choice().name}
                            </div>
                            <Show when={choice().value !== choice().name}>
                              <div class="truncate font-mono text-[10px] text-muted-foreground">
                                {choice().value}
                              </div>
                            </Show>
                            <Show when={choice().description}>
                              {(desc) => (
                                <div class="mt-0.5 text-[11px] text-muted-foreground line-clamp-2">
                                  {desc()}
                                </div>
                              )}
                            </Show>
                          </div>
                          <Show when={isSelected()}>
                            <span class="shrink-0 text-xs font-bold text-emerald-400">✓</span>
                          </Show>
                        </button>
                      );
                    }}
                  </For>
                </div>
              )}
            </Show>

            <Show
              when={
                thoughtLevelOption() && (thoughtLevelOption()?.options.length ?? 0) > 0
                  ? thoughtLevelOption()
                  : null
              }
            >
              {(opt) => (
                <div class="space-y-1.5 border-t border-border/70 pt-2.5">
                  <div class="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                    <span class="font-medium">{opt().name || "Thinking Level"}</span>
                    <Show when={configBusyId() === opt().id}>
                      <span class="font-mono text-[10px] text-sky-400">Updating…</span>
                    </Show>
                  </div>
                  <div class="flex flex-wrap gap-1.5">
                    <For each={opt().options} keyed={(c) => c.value}>
                      {(choice) => {
                        const isSelected = () => opt().current_value === choice().value;
                        return (
                          <button
                            type="button"
                            disabled={configBusyId() !== null}
                            data-effort-option={choice().value}
                            onClick={() => {
                              if (!isSelected()) {
                                void handleSelectConfigOption(opt().id, choice().value);
                              }
                            }}
                            class={[
                              "flex-1 min-w-[64px] rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-colors cursor-pointer touch-manipulation disabled:opacity-50",
                              isSelected()
                                ? "border-primary bg-accent text-foreground"
                                : "border-border/70 bg-card/60 text-muted-foreground active:text-foreground",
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

            <Show when={!modelConfigOption()}>
              <div class="text-[11px] text-muted-foreground">
                Live model switching appears automatically when the agent session exposes ACP model
                options.
              </div>
            </Show>
          </div>

          {/* Context Window & Token Usage */}
          <div class="rounded-xl border border-border bg-background p-3 space-y-3">
            <div class="space-y-1.5">
              <div class="flex items-center justify-between gap-2 text-xs">
                <span class="font-medium text-muted-foreground">Context Window</span>
                <Show
                  when={contextPercent() !== null}
                  fallback={<span class="font-mono text-muted-foreground">—</span>}
                >
                  <span
                    class={[
                      "font-mono font-semibold",
                      (contextPercent() ?? 0) >= 90
                        ? "text-red-400"
                        : (contextPercent() ?? 0) >= 70
                          ? "text-amber-400"
                          : "text-foreground",
                    ].join(" ")}
                  >
                    {(contextPercent() ?? 0) >= 10
                      ? `${Math.round(contextPercent() ?? 0)}%`
                      : `${(contextPercent() ?? 0).toFixed(1)}%`}
                  </span>
                </Show>
              </div>

              <div class="h-2 w-full overflow-hidden rounded-full bg-zinc-800">
                <div
                  class={[
                    "h-full rounded-full transition-[width,background-color] duration-300 ease-out",
                    (contextPercent() ?? 0) >= 90
                      ? "bg-red-500"
                      : (contextPercent() ?? 0) >= 70
                        ? "bg-amber-500"
                        : "bg-zinc-100",
                  ].join(" ")}
                  style={{ width: `${contextPercent() ?? 0}%` }}
                />
              </div>

              <div class="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <Show
                  when={
                    sessionUsage()?.context_used != null &&
                    sessionUsage()?.context_size != null &&
                    (sessionUsage()?.context_size ?? 0) > 0
                  }
                  fallback={<span>Waiting for agent context metrics</span>}
                >
                  <span class="font-mono">
                    {formatTokenCount(sessionUsage()?.context_used)} /{" "}
                    {formatTokenCount(sessionUsage()?.context_size)} tokens
                  </span>
                </Show>
                <Show when={sessionUsage()?.cost_amount != null || props.session.eval_cost_usd > 0}>
                  <span class="font-mono text-emerald-400">
                    {sessionUsage()?.cost_amount != null
                      ? formatCost(sessionUsage()?.cost_amount, sessionUsage()?.cost_currency)
                      : formatCost(props.session.eval_cost_usd, "USD")}
                  </span>
                </Show>
              </div>
            </div>

            <Show when={hasTokenBreakdown()}>
              <div class="grid grid-cols-3 gap-1.5 border-t border-border/70 pt-2.5">
                <div class="rounded-lg border border-border/60 bg-card/60 px-2.5 py-1.5">
                  <div class="text-[10px] uppercase tracking-wide text-muted-foreground">Input</div>
                  <div
                    class="mt-0.5 font-mono text-xs font-semibold text-foreground"
                    title={String(sessionUsage()?.input_tokens ?? "")}
                  >
                    {formatTokenCount(sessionUsage()?.input_tokens)}
                  </div>
                </div>
                <div class="rounded-lg border border-border/60 bg-card/60 px-2.5 py-1.5">
                  <div class="text-[10px] uppercase tracking-wide text-muted-foreground">Output</div>
                  <div
                    class="mt-0.5 font-mono text-xs font-semibold text-foreground"
                    title={String(sessionUsage()?.output_tokens ?? "")}
                  >
                    {formatTokenCount(sessionUsage()?.output_tokens)}
                  </div>
                </div>
                <div class="rounded-lg border border-border/60 bg-card/60 px-2.5 py-1.5">
                  <div class="text-[10px] uppercase tracking-wide text-muted-foreground">Total</div>
                  <div
                    class="mt-0.5 font-mono text-xs font-semibold text-foreground"
                    title={String(sessionUsage()?.total_tokens ?? "")}
                  >
                    {formatTokenCount(sessionUsage()?.total_tokens)}
                  </div>
                </div>
                <div class="rounded-lg border border-border/60 bg-card/60 px-2.5 py-1.5">
                  <div class="text-[10px] uppercase tracking-wide text-muted-foreground">Cache Read</div>
                  <div
                    class="mt-0.5 font-mono text-xs font-semibold text-sky-300"
                    title={String(sessionUsage()?.cached_read_tokens ?? "")}
                  >
                    {formatTokenCount(sessionUsage()?.cached_read_tokens)}
                  </div>
                </div>
                <div class="rounded-lg border border-border/60 bg-card/60 px-2.5 py-1.5">
                  <div class="text-[10px] uppercase tracking-wide text-muted-foreground">Cache Write</div>
                  <div
                    class="mt-0.5 font-mono text-xs font-semibold text-amber-300"
                    title={String(sessionUsage()?.cached_write_tokens ?? "")}
                  >
                    {formatTokenCount(sessionUsage()?.cached_write_tokens)}
                  </div>
                </div>
                <div class="rounded-lg border border-border/60 bg-card/60 px-2.5 py-1.5">
                  <div class="text-[10px] uppercase tracking-wide text-muted-foreground">Reasoning</div>
                  <div
                    class="mt-0.5 font-mono text-xs font-semibold text-zinc-300"
                    title={String(sessionUsage()?.thought_tokens ?? "")}
                  >
                    {formatTokenCount(sessionUsage()?.thought_tokens)}
                  </div>
                </div>
              </div>
            </Show>
          </div>

          {/* Filesystem & Session Metadata */}
          <div class="rounded-xl border border-border bg-background p-3 text-xs space-y-2">
            <div>
              <div class="flex items-center justify-between gap-2">
                <span class="text-muted-foreground">Working Directory</span>
                <button
                  type="button"
                  onClick={() => void handleCopyCwd()}
                  class="rounded border border-border bg-secondary px-2 py-0.5 text-[10px] font-medium text-foreground active:bg-accent cursor-pointer"
                >
                  {copiedPath() ? "Copied ✓" : "Copy"}
                </button>
              </div>
              <div class="mt-1 rounded-lg border border-border/60 bg-card/60 px-2.5 py-1.5 font-mono text-[11px] leading-snug text-zinc-200 break-all">
                {props.session.cwd}
              </div>
            </div>

            <div class="space-y-1.5 border-t border-border/70 pt-2">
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
                    <span class="text-muted-foreground">Worktree Branch</span>
                    <span class="font-mono text-emerald-400 truncate">{br()}</span>
                  </div>
                )}
              </Show>
              <Show
                when={
                  props.session.worktree_path &&
                  props.session.worktree_path !== props.session.cwd
                }
              >
                <div class="space-y-0.5">
                  <div class="text-muted-foreground">Worktree Path</div>
                  <div class="font-mono text-[11px] text-zinc-300 break-all">
                    {props.session.worktree_path}
                  </div>
                </div>
              </Show>
              <Show when={props.session.native_session_id}>
                {(nsid) => (
                  <div class="flex justify-between gap-2">
                    <span class="text-muted-foreground shrink-0">Native ID</span>
                    <span class="font-mono text-[11px] text-muted-foreground truncate">
                      {nsid()}
                    </span>
                  </div>
                )}
              </Show>
              <Show when={props.session.last_error}>
                {(err) => (
                  <div class="pt-1 text-red-400 break-words">Error: {err()}</div>
                )}
              </Show>
            </div>
          </div>

          {/* Session Actions (Add Bots, Pause/Resume, Cleanup Worktree, Delete) */}
          <div data-session-controls="true">
            <div class="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Session Actions
            </div>
            <div class="space-y-2">
              <Show when={props.onPromoteToRoom}>
                <UiButton
                  variant="secondary"
                  size="lg"
                  class="w-full"
                  disabled={actionBusy()}
                  onClick={async () => {
                    setActionBusy(true);
                    try {
                      setMetadataOpen(false);
                      await props.onPromoteToRoom?.();
                    } finally {
                      setActionBusy(false);
                    }
                  }}
                >
                  + Add Bots (Convert to Room)
                </UiButton>
              </Show>

              <UiButton
                variant="secondary"
                size="lg"
                class="w-full"
                disabled={actionBusy()}
                onClick={handleTogglePause}
              >
                {props.session.paused ? "Resume Session" : "Pause Session"}
              </UiButton>

              <Show when={props.session.worktree_path}>
                <UiButton
                  variant="outline"
                  size="lg"
                  class="w-full"
                  disabled={actionBusy()}
                  onClick={handleCleanupWorktree}
                >
                  Cleanup Worktree
                </UiButton>
              </Show>

              <UiButton
                variant="destructive"
                size="lg"
                class="w-full"
                disabled={actionBusy()}
                onClick={openDeleteConfirm}
              >
                Delete Session
              </UiButton>
            </div>
          </div>
        </div>
      </BottomSheet>

      {/* Right-Side Actions Drawer (opened by tapping the top-right drawer button or swiping right-to-left) */}
      <SideDrawer
        open={actionsOpen()}
        onOpenChange={(open) => {
          setActionsOpen(open);
          if (!open) cancelDrawerSettle?.();
        }}
        title="Actions"
        description={props.session.title || folderName(props.session.cwd)}
        dragOpenProgress={drawerDragProgress()}
        dragOpenSettling={drawerDragSettling()}
      >
        <div class="space-y-5 pb-3" data-session-actions-drawer="true">
          {/* Workspace Tools (Diff, Terminal, and Chat return) */}
          <div>
            <div class="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Workspace
            </div>
            <div class="space-y-1.5">
              <Show when={segment() !== "chat"}>
                <button
                  type="button"
                  data-drawer-action="chat"
                  onClick={() => {
                    selectSegment("chat");
                    setActionsOpen(false);
                  }}
                  class="flex w-full items-center justify-between gap-3 rounded-xl border border-border/80 bg-background px-3 py-2.5 text-left transition-colors active:bg-accent cursor-pointer touch-manipulation"
                >
                  <div class="flex items-center gap-2.5 min-w-0">
                    <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-secondary font-mono text-xs text-foreground">
                      💬
                    </span>
                    <div class="min-w-0">
                      <div class="text-xs font-semibold text-foreground">Back to Chat</div>
                      <div class="text-[11px] text-muted-foreground truncate">
                        Return to agent conversation
                      </div>
                    </div>
                  </div>
                  <span class="text-sm text-muted-foreground shrink-0">›</span>
                </button>
              </Show>

              <button
                type="button"
                data-drawer-action="diff"
                onClick={() => {
                  selectSegment("diff");
                  setActionsOpen(false);
                }}
                class={[
                  "flex w-full items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors cursor-pointer touch-manipulation",
                  segment() === "diff"
                    ? "border-emerald-500/50 bg-emerald-500/10"
                    : "border-border/80 bg-background active:bg-accent",
                ].join(" ")}
              >
                <div class="flex items-center gap-2.5 min-w-0">
                  <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-secondary font-mono text-xs font-semibold text-emerald-400">
                    ±
                  </span>
                  <div class="min-w-0">
                    <div class="text-xs font-semibold text-foreground">View Diff</div>
                    <div class="text-[11px] text-muted-foreground truncate">
                      Inspect git changes &amp; PR diff
                    </div>
                  </div>
                </div>
                <Show
                  when={segment() === "diff"}
                  fallback={<span class="text-sm text-muted-foreground shrink-0">›</span>}
                >
                  <Badge variant="success">Open</Badge>
                </Show>
              </button>

              <button
                type="button"
                data-drawer-action="term"
                onClick={() => {
                  selectSegment("term");
                  setActionsOpen(false);
                }}
                class={[
                  "flex w-full items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors cursor-pointer touch-manipulation",
                  segment() === "term"
                    ? "border-emerald-500/50 bg-emerald-500/10"
                    : "border-border/80 bg-background active:bg-accent",
                ].join(" ")}
              >
                <div class="flex items-center gap-2.5 min-w-0">
                  <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-secondary font-mono text-[11px] font-semibold text-sky-400">
                    &gt;_
                  </span>
                  <div class="min-w-0">
                    <div class="flex items-center gap-1.5">
                      <span class="text-xs font-semibold text-foreground">Terminal</span>
                      <Show when={activeTerminalId()}>
                        <span
                          class="h-1.5 w-1.5 rounded-full bg-emerald-400 shrink-0"
                          title="Shell running"
                        />
                      </Show>
                    </div>
                    <div class="text-[11px] text-muted-foreground truncate">
                      {activeTerminalId() ? "Live shell attached" : "Open interactive shell"}
                    </div>
                  </div>
                </div>
                <Show
                  when={segment() === "term"}
                  fallback={<span class="text-sm text-muted-foreground shrink-0">›</span>}
                >
                  <Badge variant="success">Open</Badge>
                </Show>
              </button>
            </div>
          </div>

          {/* Live Permission Mode Switcher */}
          <div>
            <div class="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Permission Mode
            </div>
            <div class="grid grid-cols-3 gap-1.5">
              <For each={PERMISSION_MODES}>
                {(mode) => (
                  <button
                    type="button"
                    disabled={actionBusy()}
                    onClick={() => handlePermissionMode(mode)}
                    class={[
                      "rounded-xl border py-2.5 text-xs font-semibold transition-colors cursor-pointer touch-manipulation",
                      props.session.permission_mode === mode
                        ? "border-primary bg-accent text-foreground"
                        : "border-border bg-background text-muted-foreground active:text-foreground",
                    ].join(" ")}
                  >
                    {permissionModeLabel(mode)}
                  </button>
                )}
              </For>
            </div>
          </div>
        </div>
      </SideDrawer>

      {/* Delete Session Confirmation Sheet */}
      <BottomSheet
        open={deleteConfirmOpen()}
        onOpenChange={(open) => {
          if (!open && !actionBusy()) setDeleteConfirmOpen(false);
        }}
        title="Delete Session"
        description={`${agentShortName(props.session.agent)} · ${props.session.status}`}
      >
        <div class="space-y-4 pb-2">
          <div class="rounded-xl border border-border bg-background p-3 space-y-1.5">
            <div class="text-sm font-semibold text-foreground break-words">
              {props.session.title || folderName(props.session.cwd)}
            </div>
            <div class="font-mono text-[11px] text-muted-foreground break-all">
              {props.session.cwd}
            </div>
            <Show when={props.session.last_error}>
              {(err) => (
                <div class="pt-1 text-xs text-red-400 break-words">Error: {err()}</div>
              )}
            </Show>
          </div>

          <p class="text-xs leading-relaxed text-muted-foreground">
            This stops the agent process (if running) and permanently deletes this session and its
            chat history from Sentinel.
          </p>

          <Show when={props.session.worktree_path}>
            <label class="flex items-start gap-2.5 rounded-xl border border-border bg-background p-3 cursor-pointer">
              <input
                type="checkbox"
                checked={deleteWorktreeToo()}
                onChange={(e) => setDeleteWorktreeToo(e.currentTarget.checked)}
                class="mt-0.5 h-4 w-4 rounded border-border accent-red-500"
              />
              <div class="min-w-0 text-xs">
                <div class="font-medium text-foreground">Also remove isolated git worktree</div>
                <div class="mt-0.5 font-mono text-[11px] text-muted-foreground break-all">
                  {props.session.worktree_branch || props.session.worktree_path}
                </div>
              </div>
            </label>
          </Show>

          <div class="flex gap-2">
            <UiButton
              variant="secondary"
              size="lg"
              class="flex-1"
              disabled={actionBusy()}
              onClick={() => setDeleteConfirmOpen(false)}
            >
              Cancel
            </UiButton>
            <UiButton
              variant="destructive"
              size="lg"
              class="flex-1"
              disabled={actionBusy()}
              onClick={() => void handleConfirmDeleteSession()}
            >
              {actionBusy() ? "Deleting…" : "Delete Session"}
            </UiButton>
          </div>
        </div>
      </BottomSheet>

      {/* Agent Steps Modal (Expanded Tool Calls & Thinking Steps) */}
      <BottomSheet
        open={openStepsGroup() !== null}
        onOpenChange={(open) => {
          if (!open) setOpenStepsGroupId(null);
        }}
        title="Agent Steps"
        description={
          openStepsGroup()
            ? `${formatActivityGroupSummary(openStepsGroup()!)} · ${formatTimeShort(openStepsGroup()!.lastTsMs)}`
            : undefined
        }
        tall
      >
        <Show when={openStepsGroup()}>
          {(group) => (
            <div class="space-y-2.5 pb-3">
              <div class="flex items-center justify-between gap-2 pb-1">
                <span class="text-xs text-muted-foreground">
                  {group().items.length} {group().items.length === 1 ? "step" : "steps"}
                </span>
                <div class="flex items-center gap-1.5">
                  <UiButton
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      setStepsExpandAll((prev) => ({
                        expanded: true,
                        epoch: prev.epoch + 1,
                      }))
                    }
                  >
                    Expand all
                  </UiButton>
                  <UiButton
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      setStepsExpandAll((prev) => ({
                        expanded: false,
                        epoch: prev.epoch + 1,
                      }))
                    }
                  >
                    Collapse all
                  </UiButton>
                </div>
              </div>

              <For
                each={group().items}
                keyed={(s) =>
                  s.type === "tool_call"
                    ? `tool:${s.tool_call_id}`
                    : s.type === "agent_thought"
                      ? `thought:${s.id}`
                      : `perm:${s.request_id}`
                }
              >
                {(step) => (
                  <Switch>
                    <Match when={step().type === "agent_thought"}>
                      <ThoughtAccordion
                        text={
                          step().type === "agent_thought"
                            ? (step() as Extract<TimelineItem, { type: "agent_thought" }>).text
                            : ""
                        }
                        tsMs={step().ts_ms}
                        expandAllSignal={stepsExpandAll()}
                      />
                    </Match>
                    <Match when={step().type === "tool_call"}>
                      {(() => {
                        const tc = () =>
                          step() as Extract<TimelineItem, { type: "tool_call" }>;
                        return (
                          <ToolCallChip
                            title={tc().title}
                            kind={tc().kind}
                            status={tc().status}
                            rawInput={tc().raw_input}
                            rawOutput={tc().raw_output}
                            tsMs={tc().ts_ms}
                            expandAllSignal={stepsExpandAll()}
                          />
                        );
                      })()}
                    </Match>
                    <Match when={step().type === "permission_request"}>
                      {(() => {
                        const perm = () =>
                          step() as Extract<TimelineItem, { type: "permission_request" }>;
                        return (
                          <div class="flex items-center justify-between gap-2 rounded-xl border border-border/70 bg-background/80 px-3 py-2 text-xs">
                            <span class="truncate text-muted-foreground">
                              Permission: {perm().title}
                            </span>
                            <Badge
                              variant={
                                perm().resolved_option_id
                                  ? "success"
                                  : perm().cancelled
                                    ? "destructive"
                                    : "warning"
                              }
                            >
                              {perm().resolved_option_id
                                ? "allowed"
                                : perm().cancelled
                                  ? "denied"
                                  : "pending"}
                            </Badge>
                          </div>
                        );
                      })()}
                    </Match>
                  </Switch>
                )}
              </For>
            </div>
          )}
        </Show>
      </BottomSheet>
    </div>
  );
}
