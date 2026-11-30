import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { usePlatform } from "@sentinel/ui-kit/platform";
import { api } from "../lib/api";
import {
  agentShortName,
  folderName,
  formatTimeShort,
  permissionModeLabel,
  sessionStatusVariant,
  prepareImageForPrompt,
  promptImageDataUrl,
  type PreparedPromptImage,
  applyMentionAutocomplete,
  botColorStyle,
  ensureMentionPrefix,
  findActiveMentionToken,
} from "@sentinel/ui-kit/lib";
import type {
  BotProfile,
  PendingApproval,
  PermissionMode,
  RoomDetail,
  RoomMemberSummary,
  RoomMessage,
  RoomSummary,
  TerminalSummary,
  TimelineItem,
} from "@sentinel/ui-kit/daemon";
import { MarkdownText } from "./MarkdownText";
import { MobileDiffViewer } from "./MobileDiffViewer";
import { MobileTerminalPane } from "./MobileTerminalPane";
import type { ChatSegment } from "./SessionChatView";
import { Badge, BottomSheet, SideDrawer, UiButton } from "./ui/primitives";

const PERMISSION_MODES: PermissionMode[] = ["ask", "auto_edit", "auto_all"];

export interface LiveRoomBotStream {
  handle: string;
  sessionId: string;
  messageId: string;
  text: string;
  thought: string;
  latestToolTitle: string | null;
  tsMs: number;
}

function RoomDrawerButton(props: { activeCount: number; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={() => props.onClick()}
      aria-label="Open room drawer"
      title="Open room drawer"
      data-room-drawer-trigger="true"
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
          r="16.75"
          fill="none"
          stroke={props.activeCount > 0 ? "rgba(56, 189, 248, 0.65)" : "rgba(255, 255, 255, 0.16)"}
          stroke-width="1.8"
        />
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

function RoomApprovalCard(props: {
  approval: PendingApproval;
  member: RoomMemberSummary | null;
  onResolve: (sessionId: string, requestId: string, optionId: string | null) => Promise<void>;
}) {
  const [busy, setBusy] = createSignal(false);
  const style = () => botColorStyle(props.member?.color);

  async function decide(optionId: string | null) {
    setBusy(true);
    try {
      await props.onResolve(props.approval.session_id, props.approval.request_id, optionId);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="rounded-xl border border-amber-500/45 bg-amber-950/35 p-3 shadow-lg space-y-2">
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-1.5 min-w-0">
          <Badge variant="warning">Approval Needed</Badge>
          <Show when={props.member}>
            {(m) => (
              <span
                class={`inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 font-mono text-[10px] ${style().badge}`}
              >
                <span>{m().avatar}</span>
                <span>@{m().handle}</span>
              </span>
            )}
          </Show>
        </div>
      </div>
      <div class="text-sm font-semibold text-foreground break-words">{props.approval.title}</div>
      <div class="flex flex-wrap gap-2">
        <Show
          when={props.approval.options.length > 0}
          fallback={
            <>
              <UiButton
                variant="success"
                size="md"
                class="flex-1"
                disabled={busy()}
                onClick={() => void decide("allow")}
              >
                Allow
              </UiButton>
              <UiButton
                variant="destructive"
                size="md"
                class="flex-1"
                disabled={busy()}
                onClick={() => void decide(null)}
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
                  class="flex-1 min-w-[96px]"
                  disabled={busy()}
                  onClick={() => void decide(opt().option_id)}
                >
                  {opt().name}
                </UiButton>
              );
            }}
          </For>
          <UiButton variant="outline" size="md" disabled={busy()} onClick={() => void decide(null)}>
            Deny
          </UiButton>
        </Show>
      </div>
    </div>
  );
}

function RoomMessageBubble(props: {
  message: RoomMessage;
  member: RoomMemberSummary | null;
  replyTarget: RoomMessage | null;
  isMultiBot: boolean;
  onReply: (msg: RoomMessage) => void;
  onJumpToMsg: (msgId: string) => void;
  onOpenImage: (url: string) => void;
}) {
  const [dragX, setDragX] = createSignal(0);
  let startX = 0;
  let startY = 0;
  let activeSwipe = false;
  let lockedHorizontal = false;

  const isHuman = () => props.message.sender_kind === "human";
  const isSystem = () => props.message.sender_kind === "system";
  const style = () => botColorStyle(props.member?.color);

  function onTouchStart(e: TouchEvent) {
    if (isSystem() || e.touches.length !== 1) return;
    const t = e.touches[0]!;
    // Leave the leftmost 28px edge exclusively for outer SwipeBackView!
    if (t.clientX <= 28) return;
    startX = t.clientX;
    startY = t.clientY;
    activeSwipe = true;
    lockedHorizontal = false;
  }

  function onTouchMove(e: TouchEvent) {
    if (!activeSwipe || e.touches.length !== 1) return;
    const t = e.touches[0]!;
    const dx = t.clientX - startX;
    const dy = Math.abs(t.clientY - startY);
    if (!lockedHorizontal) {
      if (dy > 14 && dy > Math.abs(dx)) {
        activeSwipe = false;
        setDragX(0);
        return;
      }
      if (dx > 12 && dx > dy * 1.4) {
        lockedHorizontal = true;
      }
    }
    if (lockedHorizontal && dx > 0) {
      setDragX(Math.min(68, dx * 0.72));
    }
  }

  function onTouchEnd() {
    if (!activeSwipe) return;
    const finalX = dragX();
    activeSwipe = false;
    lockedHorizontal = false;
    setDragX(0);
    if (finalX >= 44) {
      props.onReply(props.message);
    }
  }

  return (
    <Show
      when={!isSystem()}
      fallback={
        <div
          id={`room-msg-${props.message.id}`}
          class="flex justify-center py-0.5"
        >
          <div class="rounded-full border border-border/70 bg-card/80 px-3 py-1 text-center text-[11px] text-muted-foreground">
            {props.message.text}
          </div>
        </div>
      }
    >
      <div
        id={`room-msg-${props.message.id}`}
        data-room-message-seq={props.message.seq}
        data-swipe-ignore="true"
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
        class={`relative flex ${isHuman() ? "justify-end" : "justify-start"}`}
      >
        {/* Swipe-to-reply visual indicator */}
        <Show when={dragX() > 8}>
          <div
            class="pointer-events-none absolute left-1 top-1/2 -translate-y-1/2 flex h-7 w-7 items-center justify-center rounded-full border border-emerald-500/40 bg-emerald-500/15 text-xs text-emerald-300"
            style={{ opacity: Math.min(1, dragX() / 44) }}
          >
            ↩
          </div>
        </Show>

        <div
          style={{
            transform: dragX() > 0 ? `translateX(${dragX()}px)` : undefined,
            transition: dragX() === 0 ? "transform 160ms ease-out" : "none",
          }}
          class={[
            "max-w-[90%] rounded-2xl border px-3.5 py-2.5 shadow-xs space-y-1.5",
            isHuman()
              ? "rounded-br-sm border-zinc-700/70 bg-zinc-800/80 text-foreground"
              : `rounded-bl-sm bg-card/90 text-foreground ${style().border}`,
          ].join(" ")}
        >
          {/* Attribution Header */}
          <div class="flex items-center justify-between gap-2 text-[11px]">
            <Show
              when={!isHuman()}
              fallback={
                <div class="flex items-center gap-1.5 min-w-0">
                  <span class="font-semibold text-zinc-200">You</span>
                  <Show
                    when={props.isMultiBot && (props.message.mentions?.length ?? 0) === 0}
                  >
                    <span class="rounded bg-zinc-700/70 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      note
                    </span>
                  </Show>
                </div>
              }
            >
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="text-sm leading-none shrink-0">
                  {props.member?.avatar ?? "🤖"}
                </span>
                <span class="truncate font-semibold text-foreground">
                  {props.message.sender_name || props.member?.name || props.message.sender_handle}
                </span>
                <Show when={props.message.sender_handle}>
                  {(h) => (
                    <span class={`font-mono font-semibold shrink-0 ${style().text}`}>
                      @{h()}
                    </span>
                  )}
                </Show>
                <Show when={props.member?.model}>
                  {(m) => (
                    <span class="hidden sm:inline truncate text-[10px] text-muted-foreground">
                      · {m()}
                    </span>
                  )}
                </Show>
              </div>
            </Show>

            <div class="flex items-center gap-1.5 shrink-0">
              <span class="text-[10px] text-muted-foreground">
                {formatTimeShort(props.message.ts_ms)}
              </span>
              <button
                type="button"
                onClick={() => props.onReply(props.message)}
                data-reply-msg-btn={props.message.id}
                aria-label="Reply to message"
                title="Reply & auto-tag"
                class="flex h-6 w-6 items-center justify-center rounded-md text-xs text-muted-foreground hover:bg-accent hover:text-foreground active:bg-accent cursor-pointer touch-manipulation"
              >
                ↩
              </button>
            </div>
          </div>

          {/* Quoted Reply Preview */}
          <Show when={props.replyTarget}>
            {(orig) => (
              <button
                type="button"
                onClick={() => props.onJumpToMsg(orig().id)}
                class="block w-full rounded-lg border-l-2 border-emerald-500/70 bg-background/70 px-2.5 py-1 text-left text-[11px] text-muted-foreground active:bg-accent/50 cursor-pointer"
              >
                <span class="font-mono font-semibold text-zinc-300">
                  {orig().sender_handle ? `@${orig().sender_handle}` : orig().sender_name || "You"}
                </span>
                <span class="ml-1.5 line-clamp-1">{orig().text}</span>
              </button>
            )}
          </Show>

          {/* Attached Images */}
          <Show when={(props.message.images?.length ?? 0) > 0}>
            <div class="flex flex-wrap gap-1.5 pt-0.5">
              <For each={props.message.images ?? []}>
                {(img) => {
                  const url = () => promptImageDataUrl(img);
                  return (
                    <button
                      type="button"
                      onClick={() => props.onOpenImage(url())}
                      class="block h-24 w-24 overflow-hidden rounded-lg border border-border bg-background"
                    >
                      <img
                        src={url()}
                        alt={img.name ?? "Attached image"}
                        class="h-full w-full object-cover"
                      />
                    </button>
                  );
                }}
              </For>
            </div>
          </Show>

          {/* Message Body */}
          <Show when={props.message.text.trim().length > 0}>
            <div class="text-sm leading-relaxed break-words">
              <MarkdownText text={props.message.text} />
            </div>
          </Show>

          {/* Mentioned Bot Chips */}
          <Show when={(props.message.mentions?.length ?? 0) > 0}>
            <div class="flex flex-wrap items-center gap-1 pt-0.5">
              <For each={props.message.mentions}>
                {(handle) => (
                  <span class="rounded-md bg-sky-500/12 border border-sky-500/25 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
                    → @{handle}
                  </span>
                )}
              </For>
            </div>
          </Show>
        </div>
      </div>
    </Show>
  );
}

function RosterMemberCard(props: {
  member: RoomMemberSummary;
  isActive: boolean;
  onConfigChanged: () => Promise<void>;
  onRemove: (handle: string) => Promise<void>;
  onError: (msg: string) => void;
}) {
  const [pickerOpen, setPickerOpen] = createSignal(false);
  const [busy, setBusy] = createSignal(false);

  const style = () => botColorStyle(props.member.color);
  const configOpts = () => props.member.config_options ?? [];
  const modelOpt = createMemo(
    () =>
      configOpts().find(
        (o) => o.category?.toLowerCase() === "model" || o.id.toLowerCase() === "model",
      ) ?? null,
  );
  const thoughtOpt = createMemo(
    () =>
      configOpts().find(
        (o) =>
          o.category?.toLowerCase() === "thought_level" ||
          o.id.toLowerCase() === "thought_level",
      ) ?? null,
  );
  const activeModelName = createMemo(() => {
    const opt = modelOpt();
    if (opt) {
      const c = opt.options.find((x) => x.value === opt.current_value);
      return c?.name || opt.current_value;
    }
    return props.member.model ?? "Default (agent-managed)";
  });

  async function selectConfig(configId: string, value: string, closePicker = false) {
    setBusy(true);
    try {
      await api.setSessionConfigOption(props.member.session_id, { config_id: configId, value });
      if (closePicker) setPickerOpen(false);
      await props.onConfigChanged();
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function setPerm(mode: PermissionMode) {
    setBusy(true);
    try {
      await api.setPermissionMode(props.member.session_id, { permission_mode: mode });
      await props.onConfigChanged();
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="rounded-xl border border-border bg-background p-3 space-y-2.5">
      <div class="flex items-start justify-between gap-2">
        <div class="flex items-center gap-2 min-w-0">
          <span
            class={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border text-base ${style().badge}`}
          >
            {props.member.avatar}
          </span>
          <div class="min-w-0">
            <div class="flex items-center gap-1.5 min-w-0">
              <span class="truncate text-sm font-semibold text-foreground">
                {props.member.name}
              </span>
              <span class={`font-mono text-xs font-semibold shrink-0 ${style().text}`}>
                @{props.member.handle}
              </span>
            </div>
            <div class="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <span class="font-mono">{agentShortName(props.member.agent)}</span>
              <span>·</span>
              <span>{props.isActive ? "running" : props.member.status}</span>
              <span>·</span>
              <span class="font-mono">seen #{props.member.last_seen_seq}</span>
            </div>
          </div>
        </div>
        <button
          type="button"
          disabled={busy()}
          onClick={() => void props.onRemove(props.member.handle)}
          class="rounded-lg border border-border bg-secondary px-2 py-1 text-[11px] text-muted-foreground active:bg-red-950/70 active:text-red-300 cursor-pointer touch-manipulation"
          title="Remove bot from room"
        >
          Remove
        </button>
      </div>

      <Show when={props.member.role}>
        <div class="text-xs text-muted-foreground">{props.member.role}</div>
      </Show>

      {/* Live AI Model & Thinking Level per Bot */}
      <div class="rounded-lg border border-border/70 bg-card/60 p-2.5 space-y-2">
        <div class="flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="text-[10px] uppercase tracking-wide text-muted-foreground">AI Model</div>
            <div class="truncate text-xs font-semibold text-foreground">{activeModelName()}</div>
          </div>
          <Show when={(modelOpt()?.options.length ?? 0) > 1}>
            <button
              type="button"
              disabled={busy()}
              onClick={() => setPickerOpen((v) => !v)}
              class="rounded-md border border-border bg-secondary px-2 py-1 text-[11px] font-semibold text-foreground active:bg-accent cursor-pointer touch-manipulation"
            >
              {pickerOpen() ? "Done" : "Change"}
            </button>
          </Show>
        </div>

        <Show when={pickerOpen() && modelOpt()}>
          {(opt) => (
            <div class="max-h-44 overflow-y-auto space-y-1 border-t border-border/60 pt-2">
              <For each={opt().options} keyed={(c) => c.value}>
                {(choice) => {
                  const selected = () => opt().current_value === choice().value;
                  return (
                    <button
                      type="button"
                      disabled={busy()}
                      onClick={() =>
                        selected()
                          ? setPickerOpen(false)
                          : void selectConfig(opt().id, choice().value, true)
                      }
                      class={[
                        "flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs cursor-pointer touch-manipulation",
                        selected()
                          ? "border-emerald-500/50 bg-emerald-500/10 text-foreground"
                          : "border-border/60 bg-background text-muted-foreground",
                      ].join(" ")}
                    >
                      <span class="truncate font-medium">{choice().name}</span>
                      <Show when={selected()}>
                        <span class="text-emerald-400 font-bold">✓</span>
                      </Show>
                    </button>
                  );
                }}
              </For>
            </div>
          )}
        </Show>

        <Show when={thoughtOpt() && (thoughtOpt()?.options.length ?? 0) > 0 ? thoughtOpt() : null}>
          {(opt) => (
            <div class="flex flex-wrap gap-1 border-t border-border/60 pt-2">
              <For each={opt().options} keyed={(c) => c.value}>
                {(choice) => (
                  <button
                    type="button"
                    disabled={busy()}
                    onClick={() =>
                      opt().current_value !== choice().value &&
                      void selectConfig(opt().id, choice().value)
                    }
                    class={[
                      "flex-1 min-w-[54px] rounded-md border px-2 py-1 text-[11px] font-semibold cursor-pointer touch-manipulation",
                      opt().current_value === choice().value
                        ? "border-primary bg-accent text-foreground"
                        : "border-border/60 bg-background text-muted-foreground",
                    ].join(" ")}
                  >
                    {choice().name}
                  </button>
                )}
              </For>
            </div>
          )}
        </Show>
      </div>

      {/* Per-Bot Permission Mode */}
      <div class="grid grid-cols-3 gap-1">
        <For each={PERMISSION_MODES}>
          {(mode) => (
            <button
              type="button"
              disabled={busy()}
              onClick={() => void setPerm(mode)}
              class={[
                "rounded-lg border py-1.5 text-[11px] font-semibold transition-colors cursor-pointer touch-manipulation",
                props.member.permission_mode === mode
                  ? "border-primary bg-accent text-foreground"
                  : "border-border/70 bg-card/50 text-muted-foreground",
              ].join(" ")}
            >
              {permissionModeLabel(mode)}
            </button>
          )}
        </For>
      </div>
    </div>
  );
}

export function RoomChatView(props: {
  room: RoomSummary;
  detail: RoomDetail | null;
  liveStream: LiveRoomBotStream | null;
  bots: BotProfile[];
  terminals: TerminalSummary[];
  onBack: () => void;
  onSegmentChange?: (segment: ChatSegment) => void;
  onRefreshRoom: () => Promise<void>;
  onRoomUpdated: (room: RoomSummary) => void;
  onDeleteRoom: () => Promise<void>;
  onOpenBotsManager: () => void;
  onTerminalCreated: (term: TerminalSummary) => void;
  onError: (msg: string) => void;
}) {
  const platform = usePlatform();
  const [segment, setSegment] = createSignal<ChatSegment>("chat");
  const [rosterOpen, setRosterOpen] = createSignal(false);
  const [drawerOpen, setDrawerOpen] = createSignal(false);
  const [addBotOpen, setAddBotOpen] = createSignal(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = createSignal(false);
  const [promptText, setPromptText] = createSignal("");
  const [cursorPos, setCursorPos] = createSignal(0);
  const [replyTo, setReplyTo] = createSignal<RoomMessage | null>(null);
  const [pendingImages, setPendingImages] = createSignal<PreparedPromptImage[]>([]);
  const [attachingImages, setAttachingImages] = createSignal(false);
  const [lightboxUrl, setLightboxUrl] = createSignal<string | null>(null);
  const [sending, setSending] = createSignal(false);
  const [actionBusy, setActionBusy] = createSignal(false);
  const [diffMounted, setDiffMounted] = createSignal(false);
  const [diffRefreshTick, setDiffRefreshTick] = createSignal(0);
  const [termMounted, setTermMounted] = createSignal(false);
  const [creatingTerm, setCreatingTerm] = createSignal(false);
  const [localTerminalId, setLocalTerminalId] = createSignal<string | null>(null);
  const [pinnedToBottom, setPinnedToBottom] = createSignal(true);
  const [copiedPath, setCopiedPath] = createSignal(false);

  let scrollEl: HTMLDivElement | undefined;
  let textareaEl: HTMLTextAreaElement | undefined;
  let fileInputEl: HTMLInputElement | undefined;

  const roomId = createMemo(() => props.room.id);
  const messages = createMemo(() => props.detail?.messages ?? []);
  const approvals = createMemo(() => props.detail?.approvals ?? []);
  const memberByHandle = createMemo(() => {
    const map = new Map<string, RoomMemberSummary>();
    for (const m of props.room.members) {
      map.set(m.handle, m);
    }
    return map;
  });
  const memberBySession = createMemo(() => {
    const map = new Map<string, RoomMemberSummary>();
    for (const m of props.room.members) {
      map.set(m.session_id, m);
    }
    return map;
  });
  const messageById = createMemo(() => {
    const map = new Map<string, RoomMessage>();
    for (const m of messages()) {
      map.set(m.id, m);
    }
    return map;
  });
  const availableBotsToAdd = createMemo(() => {
    const inRoom = new Set(props.room.members.map((m) => m.bot_id));
    return props.bots.filter((b) => !inRoom.has(b.id));
  });

  const activeMention = createMemo(() => findActiveMentionToken(promptText(), cursorPos()));
  const mentionSuggestions = createMemo(() => {
    const tok = activeMention();
    if (!tok) return [];
    const q = tok.query;
    const list: Array<{
      handle: string;
      name: string;
      avatar: string;
      color: string;
      role: string;
      isAll?: boolean;
    }> = props.room.members
      .filter(
        (m) =>
          !q ||
          m.handle.toLowerCase().includes(q) ||
          m.name.toLowerCase().includes(q),
      )
      .map((m) => ({
        handle: m.handle,
        name: m.name,
        avatar: m.avatar,
        color: m.color,
        role: m.role,
      }));
    if (props.room.members.length > 1 && (!q || "all".startsWith(q))) {
      list.push({
        handle: "all",
        name: "All Bots",
        avatar: "📣",
        color: "emerald",
        role: `Queue all ${props.room.members.length} bots in serial order`,
        isAll: true,
      });
    }
    return list;
  });

  const activeTerminalId = createMemo(() => {
    if (localTerminalId()) return localTerminalId();
    const matched = props.terminals.find((t) => t.cwd === props.room.cwd);
    return matched?.id ?? null;
  });

  const hasDraft = createMemo(
    () => promptText().trim().length > 0 || pendingImages().length > 0,
  );
  const isAnyBotBusy = createMemo(
    () => Boolean(props.room.active_handle) || props.room.queued_handles.length > 0,
  );

  function selectSegment(next: ChatSegment) {
    if (next === "diff") {
      if (diffMounted()) setDiffRefreshTick((n) => n + 1);
      else setDiffMounted(true);
    } else if (next === "term") {
      setTermMounted(true);
    }
    setSegment(next);
  }

  let lastResetRoomId: string | undefined;
  createEffect(
    () => roomId(),
    (rid) => {
      if (rid === lastResetRoomId) return;
      lastResetRoomId = rid;
      setSegment("chat");
      setRosterOpen(false);
      setDrawerOpen(false);
      setAddBotOpen(false);
      setDeleteConfirmOpen(false);
      setReplyTo(null);
      setPendingImages([]);
      setDiffMounted(false);
      setTermMounted(false);
      setLocalTerminalId(null);
      setPinnedToBottom(true);
      queueMicrotask(() => scrollToBottom(false));
    },
  );

  createEffect(
    () => segment(),
    (seg) => {
      props.onSegmentChange?.(seg);
    },
  );

  const scrollSig = createMemo(
    () =>
      `${messages().length}:${props.liveStream?.text.length ?? 0}:${approvals().length}:${props.room.handoff_paused ? 1 : 0}`,
  );
  createEffect(
    () => ({ sig: scrollSig(), seg: segment() }),
    ({ seg }) => {
      if (seg === "chat" && pinnedToBottom()) {
        queueMicrotask(() => scrollToBottom(false));
      }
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
    const dist = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
    setPinnedToBottom(dist < 72);
  }

  function autoResizeTextarea() {
    if (!textareaEl) return;
    textareaEl.style.height = "auto";
    textareaEl.style.height = `${Math.min(textareaEl.scrollHeight, 132)}px`;
  }

  function handleStartReply(msg: RoomMessage) {
    setReplyTo(msg);
    if (msg.sender_kind === "bot" && msg.sender_handle) {
      const next = ensureMentionPrefix(promptText(), msg.sender_handle);
      setPromptText(next);
      setCursorPos(next.length);
    }
    queueMicrotask(() => {
      autoResizeTextarea();
      if (textareaEl) {
        textareaEl.focus();
        const len = textareaEl.value.length;
        textareaEl.setSelectionRange(len, len);
      }
    });
  }

  function handlePickMention(handle: string) {
    const tok = activeMention();
    if (tok) {
      const applied = applyMentionAutocomplete(promptText(), tok, handle);
      setPromptText(applied.text);
      setCursorPos(applied.cursorPos);
      queueMicrotask(() => {
        autoResizeTextarea();
        if (textareaEl) {
          textareaEl.focus();
          textareaEl.setSelectionRange(applied.cursorPos, applied.cursorPos);
        }
      });
    } else {
      const next = ensureMentionPrefix(promptText(), handle);
      setPromptText(next);
      setCursorPos(next.length);
      queueMicrotask(() => {
        autoResizeTextarea();
        textareaEl?.focus();
      });
    }
  }

  function jumpToMessage(msgId: string) {
    const el = document.getElementById(`room-msg-${msgId}`);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }

  async function addImageFiles(files: File[]) {
    if (files.length === 0) return;
    const available = 8 - pendingImages().length;
    if (available <= 0) {
      props.onError("Maximum 8 images per message.");
      return;
    }
    setAttachingImages(true);
    try {
      const prepared: PreparedPromptImage[] = [];
      for (const f of files.slice(0, available)) {
        prepared.push(await prepareImageForPrompt(f));
      }
      setPendingImages((prev) => [...prev, ...prepared]);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : "Failed to attach image");
    } finally {
      setAttachingImages(false);
    }
  }

  async function handleSend() {
    const text = promptText().trim();
    const images = pendingImages();
    const reply = replyTo();
    if ((!text && images.length === 0) || sending() || attachingImages()) return;

    setSending(true);
    try {
      setPromptText("");
      setCursorPos(0);
      setPendingImages([]);
      setReplyTo(null);
      if (textareaEl) textareaEl.style.height = "auto";
      setPinnedToBottom(true);

      await api.sendRoomMessage(props.room.id, {
        text,
        images: images.map(({ data_b64, mime_type, name }) => ({ data_b64, mime_type, name })),
        reply_to_msg_id: reply?.id ?? undefined,
      });
      queueMicrotask(() => scrollToBottom(true));
    } catch (err) {
      setPromptText(text);
      setPendingImages(images);
      setReplyTo(reply);
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  async function handleStopAll() {
    setActionBusy(true);
    try {
      const updated = await api.stopRoom(props.room.id);
      props.onRoomUpdated(updated);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  async function handleContinueHandoff() {
    setActionBusy(true);
    try {
      const updated = await api.continueRoomHandoff(props.room.id);
      props.onRoomUpdated(updated);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  async function handleTogglePause() {
    setActionBusy(true);
    try {
      const updated = await api.updateRoom(props.room.id, { paused: !props.room.paused });
      props.onRoomUpdated(updated);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  async function handleUpdateMaxHops(hops: number) {
    setActionBusy(true);
    try {
      const updated = await api.updateRoom(props.room.id, { max_bot_hops: hops });
      props.onRoomUpdated(updated);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  async function handleAddBot(botId: string) {
    setActionBusy(true);
    try {
      const updated = await api.addRoomMember(props.room.id, { bot_id: botId });
      props.onRoomUpdated(updated);
      setAddBotOpen(false);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  async function handleRemoveBot(handle: string) {
    setActionBusy(true);
    try {
      const updated = await api.removeRoomMember(props.room.id, handle);
      props.onRoomUpdated(updated);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  }

  async function handleCreateShell() {
    setCreatingTerm(true);
    try {
      const term = await api.createTerminal({
        cwd: props.room.cwd,
        title: `${props.room.title || folderName(props.room.cwd)} shell`,
      });
      setLocalTerminalId(term.id);
      props.onTerminalCreated(term);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingTerm(false);
    }
  }

  async function handleResolveApproval(
    sessionId: string,
    requestId: string,
    optionId: string | null,
  ) {
    try {
      await api.resolveApproval(sessionId, requestId, { option_id: optionId });
      await props.onRefreshRoom();
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCopyCwd() {
    try {
      await platform.copyText(props.room.cwd);
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1600);
    } catch {
      // Clipboard unavailable
    }
  }

  return (
    <div class="flex h-full min-h-0 flex-col bg-background" data-room-chat-view="true">
      {/* Compact Header */}
      <header class="safe-top border-b border-border bg-card shrink-0">
        <div class="flex items-center gap-2 px-2.5 py-2">
          <button
            type="button"
            onClick={() => (segment() !== "chat" ? selectSegment("chat") : props.onBack())}
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-secondary text-base text-foreground active:bg-accent cursor-pointer touch-manipulation"
            aria-label={segment() === "chat" ? "Back to chats" : "Back to room"}
          >
            ←
          </button>

          <button
            type="button"
            onClick={() => setRosterOpen(true)}
            data-room-title-trigger="true"
            class="group min-w-0 flex-1 rounded-lg px-1.5 py-0.5 text-left transition-colors active:bg-accent/70 cursor-pointer touch-manipulation"
            aria-label="Open room roster and bot models"
          >
            <div class="flex items-center gap-1.5 min-w-0">
              <span
                class={`h-2 w-2 shrink-0 rounded-full ${
                  props.room.active_handle
                    ? "bg-sky-400 animate-pulse"
                    : props.room.paused
                      ? "bg-amber-400"
                      : "bg-emerald-400"
                }`}
              />
              <h1 class="truncate text-sm font-semibold text-foreground">
                {props.room.title || folderName(props.room.cwd)}
              </h1>
              <span class="shrink-0 text-[10px] text-muted-foreground" aria-hidden="true">
                ▾
              </span>
            </div>
            <div class="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground min-w-0">
              <span class="shrink-0">
                {props.room.members.length} bot{props.room.members.length === 1 ? "" : "s"}
              </span>
              <Show when={props.room.active_handle}>
                {(h) => (
                  <>
                    <span class="shrink-0">·</span>
                    <span class="truncate font-mono text-sky-400">@{h()} running</span>
                  </>
                )}
              </Show>
              <Show when={!props.room.active_handle}>
                <>
                  <span class="shrink-0">·</span>
                  <span class="truncate">
                    {props.room.paused ? "paused" : "serial"}
                  </span>
                </>
              </Show>
            </div>
          </button>

          <RoomDrawerButton
            activeCount={props.room.active_handle ? 1 : 0}
            onClick={() => setDrawerOpen(true)}
          />
        </div>

        {/* Sub-view Bar when inspecting Diff or Terminal */}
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
              Back to Room
            </button>
          </div>
        </Show>
      </header>

      {/* Main Content */}
      <div class="relative flex flex-1 min-h-0 min-w-0 flex-col overflow-hidden">
        {/* ROOM CHAT PANEL */}
        <div
          data-segment-panel="chat"
          class={
            segment() === "chat"
              ? "relative flex flex-1 h-full w-full min-h-0 min-w-0 flex-col overflow-hidden"
              : "hidden"
          }
        >
          <div
            ref={scrollEl}
            onScroll={handleScroll}
            class="flex-1 min-h-0 overflow-y-auto scroll-touch px-3 py-3 space-y-3"
          >
            <Show
              when={messages().length > 0 || props.liveStream !== null}
              fallback={
                <div class="flex flex-col items-center justify-center gap-2.5 py-12 text-center">
                  <div class="flex items-center gap-1.5">
                    <For each={props.room.members} keyed={(m) => m.handle}>
                      {(m) => (
                        <span
                          class={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-mono text-xs ${botColorStyle(m().color).badge}`}
                        >
                          <span>{m().avatar}</span>
                          <span>@{m().handle}</span>
                        </span>
                      )}
                    </For>
                  </div>
                  <div class="text-sm font-semibold text-foreground">
                    {props.room.members.length === 0
                      ? "Add bots to start collaborating"
                      : "Tag a @bot to start"}
                  </div>
                  <div class="max-w-xs text-xs text-muted-foreground">
                    {props.room.members.length > 1
                      ? "Untagged messages stay quiet as room notes. Tag @handle to wake a specific bot, or swipe right on any message to reply."
                      : "Send a message or add more bots from the room header."}
                  </div>
                  <Show when={props.room.members.length === 0}>
                    <UiButton size="md" onClick={() => setRosterOpen(true)}>
                      + Add Bots to Room
                    </UiButton>
                  </Show>
                </div>
              }
            >
              <For each={messages()} keyed={(m) => m.id}>
                {(msg) => (
                  <RoomMessageBubble
                    message={msg()}
                    member={
                      msg().sender_handle
                        ? memberByHandle().get(msg().sender_handle!) ?? null
                        : null
                    }
                    replyTarget={
                      msg().reply_to_msg_id
                        ? messageById().get(msg().reply_to_msg_id!) ?? null
                        : null
                    }
                    isMultiBot={props.room.members.length > 1}
                    onReply={handleStartReply}
                    onJumpToMsg={jumpToMessage}
                    onOpenImage={setLightboxUrl}
                  />
                )}
              </For>

              {/* Live Streaming Bot Bubble */}
              <Show when={props.liveStream}>
                {(stream) => {
                  const member = () => memberByHandle().get(stream().handle) ?? null;
                  const style = () => botColorStyle(member()?.color);
                  return (
                    <div class="flex justify-start" data-room-live-stream="true">
                      <div
                        class={`max-w-[90%] rounded-2xl rounded-bl-sm border bg-card/90 px-3.5 py-2.5 space-y-1.5 ${style().border}`}
                      >
                        <div class="flex items-center gap-1.5 text-[11px]">
                          <span class="relative flex h-2 w-2 shrink-0">
                            <span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-sky-400 opacity-75" />
                            <span class="relative inline-flex h-2 w-2 rounded-full bg-sky-400" />
                          </span>
                          <span>{member()?.avatar ?? "🤖"}</span>
                          <span class="font-semibold text-foreground">
                            {member()?.name ?? stream().handle}
                          </span>
                          <span class={`font-mono font-semibold ${style().text}`}>
                            @{stream().handle}
                          </span>
                          <span class="text-sky-400">working…</span>
                        </div>
                        <Show when={stream().latestToolTitle}>
                          {(tool) => (
                            <div class="rounded-lg border border-border/70 bg-background/80 px-2.5 py-1 font-mono text-[11px] text-sky-300 truncate">
                              ⚙ {tool()}
                            </div>
                          )}
                        </Show>
                        <Show when={stream().text.trim().length > 0}>
                          <div class="text-sm leading-relaxed break-words">
                            <MarkdownText text={stream().text} />
                          </div>
                        </Show>
                      </div>
                    </div>
                  );
                }}
              </Show>
            </Show>

            {/* Queued Bots Banner */}
            <Show when={props.room.queued_handles.length > 0}>
              <div class="flex items-center justify-between gap-2 rounded-xl border border-sky-500/30 bg-sky-950/25 px-3 py-2 text-xs">
                <div class="flex flex-wrap items-center gap-1.5 min-w-0">
                  <span class="text-muted-foreground">Next in turn:</span>
                  <For each={props.room.queued_handles}>
                    {(h) => (
                      <span class="rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-[11px] text-sky-300">
                        @{h}
                      </span>
                    )}
                  </For>
                </div>
              </div>
            </Show>

            {/* Handoff Paused Guardrail Card */}
            <Show when={props.room.handoff_paused}>
              {(pause) => (
                <div
                  data-room-handoff-paused="true"
                  class="rounded-xl border border-amber-500/45 bg-amber-950/30 p-3 space-y-2"
                >
                  <div class="flex items-center justify-between gap-2">
                    <Badge variant="warning">Auto-Handoff Paused</Badge>
                    <span class="font-mono text-[11px] text-amber-200/80">
                      {pause().hop_count} / {props.room.max_bot_hops} hops
                    </span>
                  </div>
                  <div class="text-xs text-zinc-200">
                    Waiting to notify{" "}
                    {pause()
                      .pending_handles.map((h) => `@${h}`)
                      .join(", ")}
                    . Tap Continue to grant another {props.room.max_bot_hops} bot turns.
                  </div>
                  <div class="flex gap-2">
                    <UiButton
                      size="sm"
                      disabled={actionBusy()}
                      onClick={() => void handleContinueHandoff()}
                    >
                      Continue (+{props.room.max_bot_hops} hops)
                    </UiButton>
                    <UiButton
                      variant="secondary"
                      size="sm"
                      disabled={actionBusy()}
                      onClick={() => void handleStopAll()}
                    >
                      Dismiss
                    </UiButton>
                  </div>
                </div>
              )}
            </Show>

            {/* Pending Approvals across Room Bots */}
            <For each={approvals()} keyed={(a) => a.request_id}>
              {(appr) => (
                <RoomApprovalCard
                  approval={appr()}
                  member={memberBySession().get(appr().session_id) ?? null}
                  onResolve={handleResolveApproval}
                />
              )}
            </For>
          </div>

          {/* Composer Area */}
          <div class="relative border-t border-border bg-card px-2.5 pt-2 safe-bottom-composer shrink-0 space-y-2">
            {/* @ Autocomplete Floating Popover */}
            <Show when={mentionSuggestions().length > 0}>
              <div
                data-mention-autocomplete="true"
                class="absolute bottom-full left-2.5 right-2.5 mb-1.5 max-h-52 overflow-y-auto rounded-xl border border-border bg-popover p-1.5 shadow-2xl space-y-1 z-30"
              >
                <For each={mentionSuggestions()} keyed={(s) => s.handle}>
                  {(item) => (
                    <button
                      type="button"
                      data-mention-choice={item().handle}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => handlePickMention(item().handle)}
                      class="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-accent active:bg-accent cursor-pointer touch-manipulation"
                    >
                      <span class="text-base shrink-0">{item().avatar}</span>
                      <div class="min-w-0 flex-1">
                        <div class="flex items-center gap-1.5 text-xs">
                          <span class={`font-mono font-semibold ${botColorStyle(item().color).text}`}>
                            @{item().handle}
                          </span>
                          <span class="truncate text-foreground font-medium">{item().name}</span>
                        </div>
                        <Show when={item().role}>
                          <div class="truncate text-[11px] text-muted-foreground">
                            {item().role}
                          </div>
                        </Show>
                      </div>
                    </button>
                  )}
                </For>
              </div>
            </Show>

            {/* Quick 1-Tap @Mention Chips Strip */}
            <Show when={props.room.members.length > 0}>
              <div class="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
                <For each={props.room.members} keyed={(m) => m.handle}>
                  {(member) => (
                    <button
                      type="button"
                      data-quick-mention={member().handle}
                      onClick={() => handlePickMention(member().handle)}
                      class={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[11px] transition-colors active:opacity-80 cursor-pointer touch-manipulation ${botColorStyle(member().color).badge}`}
                    >
                      <span>{member().avatar}</span>
                      <span>@{member().handle}</span>
                    </button>
                  )}
                </For>
                <Show when={props.room.members.length > 1}>
                  <button
                    type="button"
                    data-quick-mention="all"
                    onClick={() => handlePickMention("all")}
                    class="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-secondary px-2 py-0.5 font-mono text-[11px] text-muted-foreground active:text-foreground cursor-pointer touch-manipulation"
                  >
                    @all
                  </button>
                </Show>
              </div>
            </Show>

            {/* Reply-to Preview Banner */}
            <Show when={replyTo()}>
              {(r) => (
                <div
                  data-reply-banner="true"
                  class="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/35 bg-background px-2.5 py-1.5 text-xs"
                >
                  <div class="min-w-0 truncate text-muted-foreground">
                    <span class="text-emerald-400 mr-1">↩</span>
                    <span class="font-mono font-semibold text-foreground mr-1.5">
                      {r().sender_handle ? `@${r().sender_handle}` : r().sender_name || "You"}
                    </span>
                    <span>{r().text}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setReplyTo(null)}
                    class="shrink-0 text-xs text-muted-foreground active:text-foreground px-1"
                    aria-label="Cancel reply"
                  >
                    ✕
                  </button>
                </div>
              )}
            </Show>

            {/* Pending Images */}
            <Show when={pendingImages().length > 0}>
              <div class="flex items-center gap-2 overflow-x-auto no-scrollbar pb-0.5">
                <For each={pendingImages()} keyed={(img) => img.id}>
                  {(img) => (
                    <div class="relative shrink-0">
                      <img
                        src={img().previewUrl}
                        alt={img().name ?? "Attachment"}
                        class="h-14 w-14 rounded-lg border border-border object-cover"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setPendingImages((prev) => prev.filter((x) => x.id !== img().id))
                        }
                        class="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full border border-border bg-zinc-900 text-[10px] font-bold text-zinc-100"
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
              onChange={(e) => {
                const input = e.currentTarget;
                const files = input.files ? Array.from(input.files) : [];
                input.value = "";
                void addImageFiles(files);
              }}
              class="hidden"
            />

            <div class="flex items-end gap-2 min-w-0">
              <button
                type="button"
                disabled={sending() || attachingImages()}
                onClick={() => fileInputEl?.click()}
                class="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-input bg-background text-muted-foreground active:bg-accent active:text-foreground disabled:opacity-45 cursor-pointer touch-manipulation"
                aria-label="Attach image"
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
              </button>

              <textarea
                ref={textareaEl}
                rows={1}
                value={promptText()}
                onInput={(e) => {
                  setPromptText(e.currentTarget.value);
                  setCursorPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
                  autoResizeTextarea();
                }}
                onClick={(e) =>
                  setCursorPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length)
                }
                onKeyUp={(e) =>
                  setCursorPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length)
                }
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
                placeholder="Message room (@bot)…"
                class="flex-1 min-w-0 max-h-36 resize-none rounded-xl border border-input bg-background px-3 py-2.5 text-[16px] leading-snug text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
              />

              <Show
                when={isAnyBotBusy()}
                fallback={
                  <UiButton
                    size="md"
                    class="h-11 px-4 rounded-xl"
                    disabled={sending() || attachingImages() || !hasDraft()}
                    onClick={() => void handleSend()}
                  >
                    {sending() ? "…" : "Send"}
                  </UiButton>
                }
              >
                <div class="flex items-center gap-1.5 shrink-0">
                  <UiButton
                    size="md"
                    class="h-11 px-3 rounded-xl"
                    disabled={sending() || attachingImages() || !hasDraft()}
                    onClick={() => void handleSend()}
                  >
                    {sending() ? "…" : "Send"}
                  </UiButton>
                  <button
                    type="button"
                    disabled={actionBusy()}
                    onClick={() => void handleStopAll()}
                    class="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-destructive text-destructive-foreground active:bg-red-600 disabled:opacity-45 cursor-pointer touch-manipulation"
                    aria-label="Stop all room bots"
                    title="Stop all room bots"
                  >
                    <span class="block h-3.5 w-3.5 rounded-[3px] bg-current" aria-hidden="true" />
                  </button>
                </div>
              </Show>
            </div>
          </div>
        </div>

        {/* DIFF PANEL */}
        <div
          data-segment-panel="diff"
          class={
            segment() === "diff"
              ? "relative flex flex-1 h-full w-full min-h-0 min-w-0 flex-col overflow-hidden"
              : "hidden"
          }
        >
          <Show when={diffMounted()}>
            <MobileDiffViewer
              sessionId={props.room.members[0]?.session_id ?? props.room.id}
              cwd={props.room.cwd}
              prId={null}
              refreshTrigger={diffRefreshTick()}
              onError={props.onError}
            />
          </Show>
        </div>

        {/* TERM PANEL */}
        <div
          data-segment-panel="term"
          class={
            segment() === "term"
              ? "relative flex flex-1 h-full w-full min-h-0 min-w-0 flex-col overflow-hidden"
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
                    <span class="font-mono text-zinc-300">{folderName(props.room.cwd)}</span>.
                  </div>
                  <UiButton size="lg" disabled={creatingTerm()} onClick={() => void handleCreateShell()}>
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
            <img
              src={url()}
              alt="Full size attachment"
              onClick={(e) => e.stopPropagation()}
              class="max-h-full max-w-full rounded-xl object-contain"
            />
          </div>
        )}
      </Show>

      {/* Room Roster & Per-Bot Model Sheet (opened by tapping the header title) */}
      <BottomSheet
        open={rosterOpen()}
        onOpenChange={(open) => {
          setRosterOpen(open);
          if (!open) setAddBotOpen(false);
        }}
        title={props.room.title || folderName(props.room.cwd)}
        description={`${props.room.members.length} bot(s) · serial turns · max ${props.room.max_bot_hops} hops`}
        tall
      >
        <div class="space-y-4 pb-3" data-room-roster-sheet="true">
          <div class="flex items-center justify-between gap-2">
            <div class="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Bots in Room
            </div>
            <div class="flex items-center gap-1.5">
              <UiButton
                variant="secondary"
                size="sm"
                onClick={() => setAddBotOpen((v) => !v)}
              >
                {addBotOpen() ? "Cancel" : "+ Add Bot"}
              </UiButton>
            </div>
          </div>

          <Show when={addBotOpen()}>
            <div class="rounded-xl border border-emerald-500/35 bg-background p-3 space-y-2">
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-semibold text-foreground">Add Bot to Room</span>
                <button
                  type="button"
                  onClick={() => {
                    setRosterOpen(false);
                    props.onOpenBotsManager();
                  }}
                  class="text-[11px] font-semibold text-sky-400 cursor-pointer"
                >
                  + Create New Bot
                </button>
              </div>
              <Show
                when={availableBotsToAdd().length > 0}
                fallback={
                  <div class="text-xs text-muted-foreground">
                    All your bots are already in this room. Create a new bot persona to add more.
                  </div>
                }
              >
                <div class="space-y-1.5">
                  <For each={availableBotsToAdd()} keyed={(b) => b.id}>
                    {(b) => (
                      <button
                        type="button"
                        disabled={actionBusy()}
                        onClick={() => void handleAddBot(b().id)}
                        class="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-2 text-left active:bg-accent cursor-pointer touch-manipulation"
                      >
                        <div class="flex items-center gap-2 min-w-0">
                          <span>{b().avatar}</span>
                          <div class="min-w-0">
                            <div class="text-xs font-semibold text-foreground truncate">
                              {b().name}{" "}
                              <span class={`font-mono ${botColorStyle(b().color).text}`}>
                                @{b().slug}
                              </span>
                            </div>
                            <div class="truncate text-[11px] text-muted-foreground">
                              {b().role || agentShortName(b().agent)}
                            </div>
                          </div>
                        </div>
                        <span class="text-xs font-bold text-emerald-400">+ Add</span>
                      </button>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </Show>

          <div class="space-y-2.5">
            <For each={props.room.members} keyed={(m) => m.handle}>
              {(member) => (
                <RosterMemberCard
                  member={member()}
                  isActive={props.room.active_handle === member().handle}
                  onConfigChanged={props.onRefreshRoom}
                  onRemove={handleRemoveBot}
                  onError={props.onError}
                />
              )}
            </For>
          </div>

          {/* Room Working Directory */}
          <div class="rounded-xl border border-border bg-background p-3 text-xs space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <span class="text-muted-foreground">Working Directory</span>
              <button
                type="button"
                onClick={() => void handleCopyCwd()}
                class="rounded border border-border bg-secondary px-2 py-0.5 text-[10px] font-medium text-foreground"
              >
                {copiedPath() ? "Copied ✓" : "Copy"}
              </button>
            </div>
            <div class="rounded-lg border border-border/60 bg-card/60 px-2.5 py-1.5 font-mono text-[11px] text-zinc-200 break-all">
              {props.room.cwd}
            </div>
          </div>
        </div>
      </BottomSheet>

      {/* Right-Side Room Actions Drawer */}
      <SideDrawer
        open={drawerOpen()}
        onOpenChange={setDrawerOpen}
        title="Room Actions"
        description={props.room.title || folderName(props.room.cwd)}
      >
        <div class="space-y-5 pb-3" data-room-actions-drawer="true">
          {/* Workspace Views */}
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
                    setDrawerOpen(false);
                  }}
                  class="flex w-full items-center justify-between gap-3 rounded-xl border border-border/80 bg-background px-3 py-2.5 text-left active:bg-accent cursor-pointer touch-manipulation"
                >
                  <div class="flex items-center gap-2.5 min-w-0">
                    <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-secondary text-xs">
                      💬
                    </span>
                    <div class="min-w-0">
                      <div class="text-xs font-semibold text-foreground">Back to Room</div>
                      <div class="text-[11px] text-muted-foreground truncate">
                        Return to multi-bot chat
                      </div>
                    </div>
                  </div>
                  <span class="text-sm text-muted-foreground">›</span>
                </button>
              </Show>

              <button
                type="button"
                data-drawer-action="diff"
                onClick={() => {
                  selectSegment("diff");
                  setDrawerOpen(false);
                }}
                class={[
                  "flex w-full items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-left cursor-pointer touch-manipulation",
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
                      Inspect workspace changes
                    </div>
                  </div>
                </div>
                <Show when={segment() === "diff"} fallback={<span class="text-sm text-muted-foreground">›</span>}>
                  <Badge variant="success">Open</Badge>
                </Show>
              </button>

              <button
                type="button"
                data-drawer-action="term"
                onClick={() => {
                  selectSegment("term");
                  setDrawerOpen(false);
                }}
                class={[
                  "flex w-full items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-left cursor-pointer touch-manipulation",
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
                    <div class="text-xs font-semibold text-foreground">Terminal</div>
                    <div class="text-[11px] text-muted-foreground truncate">
                      {activeTerminalId() ? "Live shell attached" : "Open interactive shell"}
                    </div>
                  </div>
                </div>
                <Show when={segment() === "term"} fallback={<span class="text-sm text-muted-foreground">›</span>}>
                  <Badge variant="success">Open</Badge>
                </Show>
              </button>
            </div>
          </div>

          {/* Max Bot Hops Guardrail */}
          <div>
            <div class="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Max Bot-to-Bot Hops
            </div>
            <div class="grid grid-cols-4 gap-1.5">
              {[3, 6, 10, 15].map((n) => (
                <button
                  type="button"
                  disabled={actionBusy()}
                  onClick={() => void handleUpdateMaxHops(n)}
                  class={[
                    "rounded-xl border py-2 font-mono text-xs font-semibold cursor-pointer touch-manipulation",
                    props.room.max_bot_hops === n
                      ? "border-primary bg-accent text-foreground"
                      : "border-border bg-background text-muted-foreground",
                  ].join(" ")}
                >
                  {n}
                </button>
              ))}
            </div>
          </div>

          {/* Room Controls */}
          <div>
            <div class="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Room Controls
            </div>
            <div class="space-y-2">
              <Show when={isAnyBotBusy()}>
                <UiButton
                  variant="destructive"
                  size="lg"
                  class="w-full"
                  disabled={actionBusy()}
                  onClick={() => {
                    setDrawerOpen(false);
                    void handleStopAll();
                  }}
                >
                  Stop All Active Bots
                </UiButton>
              </Show>

              <UiButton
                variant="secondary"
                size="lg"
                class="w-full"
                onClick={() => {
                  setDrawerOpen(false);
                  setAddBotOpen(true);
                  setRosterOpen(true);
                }}
              >
                + Add / Manage Room Bots
              </UiButton>

              <UiButton
                variant="outline"
                size="lg"
                class="w-full"
                onClick={() => {
                  setDrawerOpen(false);
                  props.onOpenBotsManager();
                }}
              >
                🤖 Edit Bot Personas (AGENT.md)
              </UiButton>

              <UiButton
                variant="secondary"
                size="lg"
                class="w-full"
                disabled={actionBusy()}
                onClick={() => void handleTogglePause()}
              >
                {props.room.paused ? "Resume Room" : "Pause Room"}
              </UiButton>

              <UiButton
                variant="destructive"
                size="lg"
                class="w-full"
                disabled={actionBusy()}
                onClick={() => {
                  setDrawerOpen(false);
                  setDeleteConfirmOpen(true);
                }}
              >
                Delete Room
              </UiButton>
            </div>
          </div>
        </div>
      </SideDrawer>

      {/* Delete Room Confirmation */}
      <BottomSheet
        open={deleteConfirmOpen()}
        onOpenChange={(open) => !actionBusy() && setDeleteConfirmOpen(open)}
        title="Delete Room"
        description={props.room.title}
      >
        <div class="space-y-4 pb-2">
          <p class="text-xs leading-relaxed text-muted-foreground">
            This stops all bots in this room and permanently deletes its room chat history. Your
            reusable bot personas will remain saved.
          </p>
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
              onClick={async () => {
                setActionBusy(true);
                try {
                  await props.onDeleteRoom();
                  setDeleteConfirmOpen(false);
                } finally {
                  setActionBusy(false);
                }
              }}
            >
              {actionBusy() ? "Deleting…" : "Delete Room"}
            </UiButton>
          </div>
        </div>
      </BottomSheet>
    </div>
  );
}
