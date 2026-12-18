import { For, Show, createEffect, createMemo, createSignal, onCleanup, onSettled } from "solid-js";
import { setVisibleChatSession, visibleChatSession } from "../../app/chat-focus";
import { useNavigation } from "../../app/navigation";
import { useToasts } from "../../app/toasts";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, UiButton } from "../../components/primitives";
import { SideDrawer } from "../../components/SideDrawer";
import { useDaemon, useSessionDetail } from "../../daemon/context";
import type { SessionSummary } from "../../daemon/generated/protocol";
import { upsertTerminal } from "../../daemon/state";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import {
  agentShortName,
  contextUsagePercent,
  folderName,
  repoGroupFromPrId,
  statusDotClass,
} from "../../lib/format";
import { groupTimelineItems, type ActivityGroupEntry } from "../../lib/timeline";
import { ApprovalCard } from "../approvals/ApprovalCard";
import { ElicitationCard } from "../elicitations/ElicitationCard";
import { useFeatures } from "../context";
import { PromoteRoomOverlay } from "../rooms/PromoteRoomOverlay";
import { DeleteSessionOverlay } from "../sessions/DeleteSessionOverlay";
import { Composer } from "./Composer";
import { attachDrawerSwipe } from "./drawer-swipe";
import { DrawerTriggerButton, PermissionModePicker, SessionInfoOverlay, sessionModel } from "./SessionInfo";
import { modeName } from "../../lib/agent-modes";
import { useSessionControls } from "./useSessionControls";
import { ChatTimelineSkeleton, ImageLightbox, StepsOverlay, TimelineEntries } from "./timeline";
import { TodoStrip } from "./TodoStrip";

export type ChatSegment = "chat" | "diff" | "term";

const SEGMENTS: Array<{ id: ChatSegment; label: string }> = [
  { id: "chat", label: "Chat" },
  { id: "diff", label: "Diff" },
  { id: "term", label: "Term" },
];

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A session's chat with its diff and terminal one tap away; reads everything from the store. */
export function SessionChat(props: {
  sessionId: string;
  /** Back to the list; shown on narrow screens, where the chat is pushed over it. */
  onBack?: () => void;
  /** The diff and terminal own horizontal swipes, so a parent swipe-back should stand down. */
  onSegmentChange?: (segment: ChatSegment) => void;
}) {
  const detail = useSessionDetail(() => props.sessionId);
  return (
    <Show
      when={detail.session()}
      fallback={
        <div data-session-chat={props.sessionId} class="relative flex h-full min-h-0 flex-col bg-background">
          <header
            class="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center gap-2 px-2.5 pb-1"
            style={{ "padding-top": "calc(env(safe-area-inset-top, 0px) + var(--safe-top-extra, 0px) + 0.5rem)" }}
          >
            <div class="pointer-events-auto h-[52px] w-[52px] shrink-0">
              <Show when={props.onBack}>
                <BackButton onClick={() => props.onBack?.()} label="Back to sessions" />
              </Show>
            </div>
            <div class="flex min-w-0 flex-1 justify-center">
              <div class="flex h-[52px] w-full max-w-md items-center justify-center rounded-full border border-border bg-card/95 px-4 shadow-2xl backdrop-blur-sm">
                <span class="text-sm font-semibold text-muted-foreground">Session</span>
              </div>
            </div>
            <div class="h-[52px] w-[52px] shrink-0" />
          </header>
          <div
            class="flex-1 px-3 pb-3"
            style={{ "padding-top": "calc(env(safe-area-inset-top, 0px) + var(--safe-top-extra, 0px) + 4.5rem)" }}
          >
            <Show
              when={detail.error()}
              fallback={<ChatTimelineSkeleton />}
            >
              {(err) => (
                <div class="space-y-2 rounded-xl border border-status-error/40 bg-status-error/10 p-3">
                  <div class="text-xs font-semibold text-status-error">Failed to load session</div>
                  <div class="whitespace-pre-wrap break-words text-xs text-foreground/90">{err()}</div>
                  <UiButton variant="secondary" size="sm" onClick={() => detail.reload()}>
                    Retry
                  </UiButton>
                </div>
              )}
            </Show>
          </div>
        </div>
      }
    >
      {(session) => <LoadedSessionChat session={session()} detail={detail} onBack={props.onBack} onSegmentChange={props.onSegmentChange} />}
    </Show>
  );
}

function BackButton(props: { onClick: () => void; label: string }) {
  return (
    <button
      type="button"
      onClick={() => props.onClick()}
      class="flex h-full w-full shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-full border border-border bg-card/95 text-foreground shadow-2xl backdrop-blur-sm hover:bg-card active:bg-accent"
      aria-label={props.label}
    >
      <PhosphorIcon name="arrow-left" class="h-5 w-5" />
    </button>
  );
}

function LoadedSessionChat(props: {
  session: SessionSummary;
  detail: ReturnType<typeof useSessionDetail>;
  onBack?: () => void;
  onSegmentChange?: (segment: ChatSegment) => void;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const nav = useNavigation();
  const bp = useBreakpoint();
  const { slots } = useFeatures();

  const [segment, setSegment] = createSignal<ChatSegment>("chat");
  const [diffMounted, setDiffMounted] = createSignal(false);
  const [diffTick, setDiffTick] = createSignal(0);
  const [termMounted, setTermMounted] = createSignal(false);
  const [infoOpen, setInfoOpen] = createSignal(false);
  const [actionsOpen, setActionsOpen] = createSignal(false);
  const [deleteOpen, setDeleteOpen] = createSignal(false);
  const [promoteOpen, setPromoteOpen] = createSignal(false);
  const [drawerDrag, setDrawerDrag] = createSignal<{ progress: number | null; settling: boolean }>({
    progress: null,
    settling: false,
  });
  const [openGroupId, setOpenGroupId] = createSignal<string | null>(null);
  const [lightboxUrl, setLightboxUrl] = createSignal<string | null>(null);
  const [pinned, setPinned] = createSignal(true);
  const [creatingTerm, setCreatingTerm] = createSignal(false);
  const [localTerminalId, setLocalTerminalId] = createSignal<string | null>(null);
  const [dockHeight, setDockHeight] = createSignal(0);
  const [headerHeight, setHeaderHeight] = createSignal(0);

  let rootEl: HTMLDivElement | undefined;
  let scrollEl: HTMLDivElement | undefined;
  let dockEl: HTMLDivElement | undefined;
  let headerEl: HTMLElement | undefined;
  let lastClientHeight = 0;
  let cancelDrawerSwipe: (() => void) | undefined;
  // Last id seen while mounted: reading `props.session` in cleanup would read the parent
  // <Show>'s accessor after it has been disposed.
  let lastSessionId = "";

  const session = () => props.session;
  const model = sessionModel(session);
  const controls = useSessionControls(session);
  const contextPercent = createMemo(() => contextUsagePercent(session().usage ?? null));
  const entries = createMemo(() => groupTimelineItems(props.detail.timeline()));
  const commandNames = createMemo(
    () => session().available_commands?.map((command) => command.name) ?? [],
  );
  const openGroup = createMemo<ActivityGroupEntry | null>(() => {
    const id = openGroupId();
    if (!id) return null;
    const found = entries().find((e) => e.type === "activity_group" && e.id === id);
    return (found as ActivityGroupEntry | undefined) ?? null;
  });
  const linkedPrs = createMemo(() => daemon.state.prs.filter((p) => p.session_id === session().id));
  const linkedItems = createMemo(() =>
    daemon.state.routines.flatMap((r) => r.items).filter((i) => i.session_id === session().id && !i.dismissed),
  );
  const activeTerminalId = createMemo(
    () =>
      localTerminalId() ??
      session().terminal_id ??
      daemon.state.terminals.find((t) => t.session_id === session().id)?.id ??
      null,
  );
  const title = () => session().title || folderName(session().cwd);

  function selectSegment(next: ChatSegment) {
    if (next === "diff") {
      if (diffMounted()) setDiffTick((n) => n + 1);
      else setDiffMounted(true);
    }
    if (next === "term") setTermMounted(true);
    setSegment(next);
  }

  createEffect(segment, (seg) => void props.onSegmentChange?.(seg));
  createEffect(segment, (seg) => {
    const id = session().id;
    lastSessionId = id;
    setVisibleChatSession(seg === "chat" ? id : null);
  });
  onCleanup(() => {
    if (visibleChatSession() === lastSessionId) setVisibleChatSession(null);
  });

  function scrollToBottom(smooth = true) {
    if (!scrollEl) return;
    scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    setPinned(true);
  }

  function onScroll() {
    if (!scrollEl) return;
    // A resize (the iOS keyboard) is not the user scrolling away.
    if (lastClientHeight > 0 && scrollEl.clientHeight !== lastClientHeight) {
      if (pinned()) scrollEl.scrollTop = scrollEl.scrollHeight;
      lastClientHeight = scrollEl.clientHeight;
      return;
    }
    setPinned(scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 72);
  }

  const scrollSignature = createMemo(() => {
    const items = props.detail.timeline();
    const last = items[items.length - 1];
    const lastLen = last && "text" in last && typeof last.text === "string" ? last.text.length : 0;
    return `${items.length}:${lastLen}:${props.detail.approvals().length}`;
  });

  createEffect(
    () => ({ sig: scrollSignature(), seg: segment() }),
    ({ seg }) => {
      if (seg === "chat" && pinned()) queueMicrotask(() => scrollToBottom(false));
    },
  );

  // Keeps the chat on its last message while the container resizes (keyboard open/close).
  createEffect(segment, (seg) => {
    if (seg !== "chat" || !scrollEl || typeof ResizeObserver === "undefined") return;
    const el = scrollEl;
    lastClientHeight = el.clientHeight;
    if (pinned()) el.scrollTop = el.scrollHeight;
    const ro = new ResizeObserver(() => {
      if (el.clientHeight === lastClientHeight) return;
      lastClientHeight = el.clientHeight;
      if (pinned()) el.scrollTop = el.scrollHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  });

  onSettled(() => {
    if (!rootEl) return;
    const swipe = attachDrawerSwipe(rootEl, {
      enabled: () =>
        !actionsOpen() && !infoOpen() && !deleteOpen() && openGroupId() === null && lightboxUrl() === null,
      onProgress: (progress, settling) => setDrawerDrag({ progress, settling }),
      onOpen: () => setActionsOpen(true),
    });
    cancelDrawerSwipe = swipe.cancel;
    return () => {
      cancelDrawerSwipe = undefined;
      swipe.dispose();
    };
  });

  onSettled(() => {
    if (!dockEl || typeof ResizeObserver === "undefined") return;
    const measure = () => setDockHeight(Math.ceil(dockEl!.getBoundingClientRect().height));
    const ro = new ResizeObserver(measure);
    ro.observe(dockEl);
    measure();
    return () => ro.disconnect();
  });

  onSettled(() => {
    if (!headerEl || typeof ResizeObserver === "undefined") return;
    const measure = () => setHeaderHeight(Math.ceil(headerEl!.getBoundingClientRect().height));
    const ro = new ResizeObserver(measure);
    ro.observe(headerEl);
    measure();
    return () => ro.disconnect();
  });

  async function openShell() {
    setCreatingTerm(true);
    try {
      const term = await daemon.api.createTerminal({
        cwd: session().cwd,
        session_id: session().id,
        title: `${folderName(session().cwd)} shell`,
      });
      daemon.update((d) => upsertTerminal(d, term));
      setLocalTerminalId(term.id);
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setCreatingTerm(false);
    }
  }

  const panelClass = (id: ChatSegment) =>
    segment() === id ? "relative flex h-full w-full min-h-0 min-w-0 max-w-full flex-1 flex-col overflow-hidden" : "hidden";

  return (
    <div ref={rootEl} data-session-chat={session().id} class="relative flex h-full min-h-0 flex-col bg-background">
      <header
        ref={headerEl}
        data-session-header=""
        class="pointer-events-none absolute inset-x-0 top-0 z-20 flex flex-col gap-1.5 px-2.5 pb-1"
        style={{ "padding-top": "calc(env(safe-area-inset-top, 0px) + var(--safe-top-extra, 0px) + 0.5rem)" }}
      >
        <div class="flex items-stretch gap-2">
          <div class="pointer-events-auto h-[52px] w-[52px] shrink-0">
            <Show when={props.onBack || segment() !== "chat"}>
              <BackButton
                onClick={() => (segment() !== "chat" ? selectSegment("chat") : props.onBack?.())}
                label={segment() === "chat" ? "Back to sessions" : "Back to chat"}
              />
            </Show>
          </div>

          <div class="flex min-w-0 flex-1 justify-center">
            <button
              type="button"
              onClick={() => setInfoOpen(true)}
              aria-label="Open session details, model settings and actions"
              data-session-title-trigger="true"
              class="pointer-events-auto flex h-[52px] w-full max-w-md min-w-0 cursor-pointer touch-manipulation flex-col items-center justify-center rounded-full border border-border bg-card/95 px-4 text-center shadow-2xl backdrop-blur-sm transition-colors hover:bg-card active:bg-accent"
            >
              <div class="flex max-w-full min-w-0 items-center justify-center gap-1.5">
                <span class={`h-2 w-2 shrink-0 rounded-full ${statusDotClass(session().status)}`} />
                <h1 class="truncate text-sm font-semibold text-foreground">{title()}</h1>
                <PhosphorIcon name="caret-down" class="h-3 w-3 shrink-0 text-muted-foreground" />
              </div>
              <div class="mt-0.5 flex max-w-full min-w-0 items-center justify-center gap-1.5 text-[11px] leading-4 text-muted-foreground">
                <Show when={!bp.isWide() && segment() !== "chat"}>
                  <span class="shrink-0 font-medium text-foreground">{segment() === "diff" ? "Diff" : "Terminal"}</span>
                  <span class="shrink-0">·</span>
                </Show>
                <span class="shrink-0 font-mono text-foreground/85">{agentShortName(session().agent)}</span>
                <span class="shrink-0">·</span>
                <span class="shrink-0">{session().status}</span>
                <Show when={session().worktree_branch}>
                  {(branch) => (
                    <span class="hidden truncate font-mono text-action lg:inline" title={session().worktree_path ?? undefined}>
                      · <PhosphorIcon name="git-branch" class="inline h-3 w-3" /> {branch()}
                    </span>
                  )}
                </Show>
                <Show when={session().paused}>
                  <Badge variant="warning">paused</Badge>
                </Show>
              </div>
            </button>
          </div>

          <div class="pointer-events-auto h-[52px] w-[52px] shrink-0">
            <DrawerTriggerButton percent={contextPercent()} onClick={() => setActionsOpen(true)} />
          </div>
        </div>

        <Show when={bp.isWide()}>
          <div
            role="tablist"
            aria-label="Session pane"
            class="pointer-events-auto mx-auto inline-flex items-center rounded-full border border-border bg-card/95 p-0.5 shadow-lg backdrop-blur-sm"
          >
            <For each={SEGMENTS}>
              {(seg) => (
                <button
                  type="button"
                  role="tab"
                  data-segment-tab={seg.id}
                  aria-selected={segment() === seg.id ? "true" : "false"}
                  onClick={() => selectSegment(seg.id)}
                  class={[
                    "cursor-pointer rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors",
                    segment() === seg.id ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground",
                  ].join(" ")}
                >
                  {seg.label}
                </button>
              )}
            </For>
          </div>
        </Show>

        <Show when={linkedPrs().length > 0 || linkedItems().length > 0}>
          <div
            data-linked-bar=""
            class="no-scrollbar pointer-events-auto mx-auto flex max-w-full items-center gap-2 overflow-x-auto rounded-full border border-border/70 bg-card/90 px-3 py-1 text-[11px] shadow-lg backdrop-blur-sm"
          >
            <span class="shrink-0 text-muted-foreground">Linked:</span>
            <For each={linkedPrs()}>
              {(pr) => (
                <button
                  type="button"
                  onClick={() => nav.open({ kind: "view", view: "prs", rest: [pr.id] })}
                  class="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-accent-gold/40 bg-accent-gold-soft/70 px-2 py-0.5 text-action hover:bg-accent-gold-soft active:bg-accent-gold-soft"
                >
                  <span>PR {repoGroupFromPrId(pr.id).number || pr.id}</span>
                  <Show when={pr.human_open > 0}>
                    <span class="text-status-waiting">({pr.human_open} human)</span>
                  </Show>
                </button>
              )}
            </For>
            <For each={linkedItems()}>
              {(item) => (
                <button
                  type="button"
                  onClick={() => nav.open({ kind: "view", view: "routines", rest: [item.routine_id] })}
                  class="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-border bg-secondary px-2 py-0.5 text-foreground hover:bg-accent active:bg-accent"
                >
                  <span class="font-mono">{item.item_key}</span>
                  <span class="text-muted-foreground">· {item.status}</span>
                </button>
              )}
            </For>
          </div>
        </Show>
      </header>

      <div
        class="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        style={{ "--chat-header-height": `${headerHeight()}px` }}
      >
        <div
          data-segment-panel="chat"
          aria-hidden={segment() !== "chat" ? "true" : undefined}
          class={panelClass("chat")}
          style={{ "--chat-dock-height": `${dockHeight()}px` }}
        >
          <div class="relative flex min-h-0 min-w-0 flex-1 flex-col">
            <div
              ref={scrollEl}
              onScroll={onScroll}
              class="scroll-touch min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3"
              style={{
                "padding-top": "calc(var(--chat-header-height, 0px) + 0.75rem)",
                "padding-bottom": "calc(var(--chat-dock-height, 0px) + 0.75rem)",
              }}
            >
              <div class="mx-auto max-w-4xl space-y-3">
                <Show when={props.detail.error() || session().status === "error"}>
                  <div class="space-y-2 rounded-xl border border-status-error/40 bg-status-error/10 p-3">
                    <div class="text-xs font-semibold text-status-error">
                      {props.detail.error() ? "Failed to load session" : "Session is in an error state"}
                    </div>
                    <div class="whitespace-pre-wrap break-words text-xs text-foreground/90">
                      {props.detail.error() ||
                        session().last_error ||
                        "This session encountered an error and may no longer be usable."}
                    </div>
                    <div class="flex flex-wrap gap-2">
                      <Show when={props.detail.error()}>
                        <UiButton variant="secondary" size="sm" onClick={() => props.detail.reload()}>
                          Retry
                        </UiButton>
                      </Show>
                      <UiButton variant="destructive" size="sm" onClick={() => setDeleteOpen(true)}>
                        Delete session
                      </UiButton>
                    </div>
                  </div>
                </Show>
                <Show when={!props.detail.error() && session().status !== "error" ? session().last_error : null}>
                  {(err) => (
                    <div class="rounded-lg border border-status-error/35 bg-status-error/10 px-3 py-1.5 text-xs text-status-error">
                      Last error: {err()}
                    </div>
                  )}
                </Show>

                <Show
                  when={entries().length > 0}
                  fallback={
                    <Show when={!props.detail.loading()} fallback={<ChatTimelineSkeleton />}>
                      <Show when={!props.detail.error()}>
                        <div data-chat-empty="" class="flex flex-col items-center justify-center gap-2 py-12 text-center">
                          <div class="rounded-full border border-border bg-card px-3 py-1 font-mono text-xs text-status-running">
                            {agentShortName(session().agent)}
                            <Show when={controls.mode()}>{(m) => <> · {modeName(m().options, m().current_value)}</>}</Show>
                          </div>
                          <div class="text-sm font-medium text-foreground">Ready for your prompt</div>
                          <div class="max-w-xs break-all font-mono text-[11px] text-muted-foreground">{session().cwd}</div>
                        </div>
                      </Show>
                    </Show>
                  }
                >
                  <TimelineEntries
                    entries={entries()}
                    running={session().status === "running"}
                    commands={commandNames()}
                    onOpenGroup={setOpenGroupId}
                    onOpenImage={setLightboxUrl}
                  />
                </Show>

                <Show when={session().status === "running" && props.detail.elicitations().length === 0}>
                  <div class="flex items-center gap-2 px-1 text-xs text-status-running">
                    <span class="h-2 w-2 animate-ping rounded-full bg-status-running" />
                    <span>Agent is working…</span>
                  </div>
                </Show>
              </div>
            </div>

            <Show when={!pinned()}>
              <button
                type="button"
                onClick={() => scrollToBottom(true)}
                style={{ bottom: "calc(var(--chat-dock-height, 0px) + 0.75rem)" }}
                class="absolute right-3 z-20 cursor-pointer rounded-full border border-border bg-card/95 px-3 py-1.5 text-xs font-semibold text-foreground shadow-lg hover:bg-accent active:bg-accent"
              >
                <PhosphorIcon name="arrow-down" class="mr-1 inline h-3 w-3" /> Latest
              </button>
            </Show>
          </div>

          <div
            data-composer-fade=""
            aria-hidden="true"
            class="pointer-events-none absolute inset-x-0 bottom-0 z-10"
            style={{ height: "var(--chat-dock-height, 0px)" }}
          >
            <div
              class="absolute inset-0 backdrop-blur-[6px]"
              style={{
                "mask-image": "linear-gradient(to bottom, transparent 0%, black 70%, black 100%)",
                "-webkit-mask-image": "linear-gradient(to bottom, transparent 0%, black 70%, black 100%)",
              }}
            />
            <div class="absolute inset-0 bg-gradient-to-b from-transparent via-background/70 to-background" />
          </div>

          <div ref={dockEl} data-composer-dock="" class="absolute inset-x-0 bottom-0 z-20 flex flex-col">
            <TodoStrip todos={props.detail.todos()} />

            <Show when={props.detail.approvals().length > 0}>
              <div class="scroll-touch max-h-60 shrink-0 overflow-y-auto border-t border-accent-gold/40 bg-background/95 px-3 py-2">
                <div class="mx-auto w-full max-w-4xl space-y-2">
                  <For each={props.detail.approvals()} keyed={(a) => a.request_id}>
                    {(approval) => <ApprovalCard approval={approval()} />}
                  </For>
                </div>
              </div>
            </Show>

            <Show
              keyed
              when={props.detail.elicitations()[0] ?? null}
              fallback={
                <Composer
                  session={session()}
                  queue={props.detail.queue()}
                  controls={controls}
                  model={model}
                  onOpenImage={setLightboxUrl}
                  onSend={() => {
                    setPinned(true);
                    queueMicrotask(() => scrollToBottom(true));
                  }}
                  onFocus={() => {
                    if (pinned()) queueMicrotask(() => scrollToBottom(false));
                  }}
                  onShiftTab={bp.isWide() ? () => void controls.cycleMode() : undefined}
                />
              }
            >
              {(elicitation) => (
                <div class="shrink-0 border-t border-accent-gold/40 bg-background/95 px-3 py-2">
                  <div class="mx-auto w-full max-w-4xl">
                    <ElicitationCard elicitation={elicitation} />
                    <Show when={props.detail.elicitations().length > 1}>
                      <div class="mt-1 text-center text-[11px] text-muted-foreground">
                        {props.detail.elicitations().length - 1} more question
                        {props.detail.elicitations().length - 1 === 1 ? "" : "s"} waiting
                      </div>
                    </Show>
                  </div>
                </div>
              )}
            </Show>
          </div>
        </div>

        <div
          data-segment-panel="diff"
          aria-hidden={segment() !== "diff" ? "true" : undefined}
          class={panelClass("diff")}
          style={{ "padding-top": "var(--chat-header-height, 0px)" }}
        >
          <Show when={diffMounted()}>
            {slots.renderDiff({
              get session() {
                return session();
              },
              get prId() {
                return linkedPrs()[0]?.id ?? null;
              },
              get refreshTick() {
                return diffTick();
              },
            })}
          </Show>
        </div>

        {/* Kept mounted after the first visit so the PTY stays attached. */}
        <div
          data-segment-panel="term"
          aria-hidden={segment() !== "term" ? "true" : undefined}
          class={panelClass("term")}
          style={{ "padding-top": "var(--chat-header-height, 0px)" }}
        >
          <Show when={termMounted()}>
            <Show
              when={activeTerminalId()}
              fallback={
                <div class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                  <div class="text-sm font-semibold text-foreground">No shell attached</div>
                  <div class="max-w-xs text-xs text-muted-foreground">
                    Start an interactive shell inside <span class="font-mono text-foreground">{folderName(session().cwd)}</span> to
                    run tests, inspect logs, or use git.
                  </div>
                  <UiButton size="lg" disabled={creatingTerm()} onClick={() => void openShell()}>
                    {creatingTerm() ? (
                      "Opening shell…"
                    ) : (
                      <>
                        <PhosphorIcon name="plus" class="h-3.5 w-3.5" /> Open shell here
                      </>
                    )}
                  </UiButton>
                </div>
              }
            >
              {(tid) => slots.renderTerminal({ get terminalId() { return tid(); } })}
            </Show>
          </Show>
        </div>

        <div
          data-header-fade=""
          aria-hidden="true"
          class="pointer-events-none absolute inset-x-0 top-0 z-10"
          style={{ height: "var(--chat-header-height, 0px)" }}
        >
          <div
            class="absolute inset-0 backdrop-blur-[6px]"
            style={{
              "mask-image": "linear-gradient(to bottom, black 0%, black 35%, transparent 100%)",
              "-webkit-mask-image": "linear-gradient(to bottom, black 0%, black 35%, transparent 100%)",
            }}
          />
          <div class="absolute inset-0 bg-gradient-to-b from-background via-background/80 to-transparent" />
        </div>
      </div>

      <ImageLightbox url={lightboxUrl()} onClose={() => setLightboxUrl(null)} />

      <SessionInfoOverlay
        session={session()}
        open={infoOpen()}
        onOpenChange={setInfoOpen}
        onDelete={() => setDeleteOpen(true)}
        onPromote={() => setPromoteOpen(true)}
      />

      <SideDrawer
        open={actionsOpen()}
        onOpenChange={(open) => {
          setActionsOpen(open);
          if (!open) cancelDrawerSwipe?.();
        }}
        title="Actions"
        description={title()}
        dragOpenProgress={drawerDrag().progress}
        dragOpenSettling={drawerDrag().settling}
      >
        <div class="space-y-5 pb-3" data-session-actions-drawer="true">
          <div>
            <div class="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Workspace</div>
            <div class="space-y-1.5">
              <For each={SEGMENTS}>
                {(seg) => (
                  <Show when={seg.id !== "chat" || segment() !== "chat"}>
                    <button
                      type="button"
                      data-drawer-action={seg.id}
                      onClick={() => {
                        selectSegment(seg.id);
                        setActionsOpen(false);
                      }}
                      class={[
                        "flex w-full cursor-pointer touch-manipulation items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors",
                        segment() === seg.id && seg.id !== "chat"
                          ? "border-action/50 bg-action/10"
                          : "border-border/80 bg-background hover:bg-accent active:bg-accent",
                      ].join(" ")}
                    >
                      <div class="flex min-w-0 items-center gap-2.5">
                        <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-secondary text-action">
                          <PhosphorIcon
                            name={seg.id === "chat" ? "chats-circle" : seg.id === "diff" ? "git-diff" : "terminal-window"}
                            class="h-4 w-4"
                          />
                        </span>
                        <div class="min-w-0">
                          <div class="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                            {seg.id === "chat" ? "Back to chat" : seg.id === "diff" ? "View diff" : "Terminal"}
                            <Show when={seg.id === "term" && activeTerminalId()}>
                              <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-status-running" title="Shell running" />
                            </Show>
                          </div>
                          <div class="truncate text-[11px] text-muted-foreground">
                            {seg.id === "chat"
                              ? "Return to the agent conversation"
                              : seg.id === "diff"
                                ? "Inspect git changes & PR diff"
                                : activeTerminalId()
                                  ? "Live shell attached"
                                  : "Open an interactive shell"}
                          </div>
                        </div>
                      </div>
                      <Show
                        when={segment() === seg.id && seg.id !== "chat"}
                        fallback={<PhosphorIcon name="caret-right" class="h-4 w-4 shrink-0 text-muted-foreground" />}
                      >
                        <Badge variant="success">Open</Badge>
                      </Show>
                    </button>
                  </Show>
                )}
              </For>
            </div>
          </div>
          <div>
            <div class="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Permission mode</div>
            <PermissionModePicker session={session()} />
          </div>
        </div>
      </SideDrawer>

      <DeleteSessionOverlay session={deleteOpen() ? session() : null} onClose={() => setDeleteOpen(false)} />
      <Show when={slots.rooms}>
        <PromoteRoomOverlay session={promoteOpen() ? session() : null} onClose={() => setPromoteOpen(false)} />
      </Show>
      <StepsOverlay group={openGroup()} onClose={() => setOpenGroupId(null)} />
    </div>
  );
}
