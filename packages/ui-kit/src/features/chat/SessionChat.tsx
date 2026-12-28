import { For, Show, createEffect, createMemo, createSignal, onCleanup, onSettled } from "solid-js";
import type { JSX } from "@solidjs/web";
import { setVisibleChatSession, visibleChatSession } from "../../app/chat-focus";
import { useNavigation } from "../../app/navigation";
import { projectHash } from "../../app/route-selection";
import { useToasts } from "../../app/toasts";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { LeashLoader } from "../../components/LeashLoader";
import { Badge, UiButton } from "../../components/primitives";
import { SideDrawer } from "../../components/SideDrawer";
import { useDaemon, useSessionDetail } from "../../daemon/context";
import { hostKey, isLocalHost, normalizeHostId } from "../../daemon/hosts";
import type { ArtifactSummary, QueuedPrompt, SessionSummary, TimelineItem } from "../../daemon/generated/protocol";
import { upsertTerminal } from "../../daemon/state";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { useHotkeys } from "../../hooks/useHotkeys";
import { useStickToBottom } from "../../hooks/useStickToBottom";
import {
  agentShortName,
  contextUsagePercent,
  folderName,
  repoGroupFromPrId,
  statusDotClass,
} from "../../lib/format";
import {
  groupTimelineItems,
  timelineEntryContainsCursor,
  timelineEntryCursor,
  timelineItemCursor,
  type ActivityGroupEntry,
} from "../../lib/timeline";
import { writeSessionBookmark } from "../../lib/session-bookmarks";
import { ApprovalCard } from "../approvals/ApprovalCard";
import { ElicitationCard } from "../elicitations/ElicitationCard";
import { useFeatures } from "../context";
import { PromoteRoomOverlay } from "../rooms/PromoteRoomOverlay";
import { AttachToProjectOverlay, CreateProjectOverlay, ProjectPill } from "../projects/ProjectDialogs";
import { DeleteSessionOverlay } from "../sessions/DeleteSessionOverlay";
import { useHeaderActions } from "../../components/chrome";
import { ArtifactSection, artifactDeepLink, mergeArtifacts } from "./ArtifactList";
import { Composer } from "./Composer";
import { QueuedMessages } from "./QueuedMessages";
import { attachDrawerSwipe } from "./drawer-swipe";
import {
  CHAT_ACTIONS_INLINE_MIN_WIDTH,
  ChatActionsPanel,
  ChatTopbarActions,
  useElementWidth,
} from "./ChatActions";
import {
  ContextUsageStats,
  DrawerTriggerButton,
  PermissionModePicker,
  SessionInfoOverlay,
  SessionMetadataContent,
  sessionModel,
} from "./SessionInfo";
import { modeName } from "../../lib/agent-modes";
import { useSessionControls } from "./useSessionControls";
import { ChatTimelineSkeleton, ImageLightbox, StepsOverlay, TimelineEntries } from "./timeline";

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
  hostId?: string;
  /** Back to the list; shown on narrow screens, where the chat is pushed over it. */
  onBack?: () => void;
  /** The diff and terminal own horizontal swipes, so a parent swipe-back should stand down. */
  onSegmentChange?: (segment: ChatSegment) => void;
  /**
   * Rendered inside a parent surface (e.g. the Projects right rail): does not claim global topbar
   * actions and reports its topbar actions via `onHeaderActions`. Wide layouts keep the stacked
   * inline Actions rail beside the chat; narrow layouts use the overlay SideDrawer.
   */
  embedded?: boolean;
  onHeaderActions?: (render: () => JSX.Element) => () => void;
  onDetachFromProject?: () => void;
  onOpenInSessions?: () => void;
}) {
  const hostId = () => normalizeHostId(props.hostId);
  const detail = useSessionDetail(() => props.sessionId, hostId);
  const bp = useBreakpoint();
  return (
    <Show
      when={detail.session()}
      fallback={
        <div data-session-chat={props.sessionId} class="relative flex h-full min-h-0 flex-col bg-background">
          <Show when={!bp.isWide()}>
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
          </Show>
          <div
            class="flex-1 px-3 pb-3"
            style={{
              "padding-top": bp.isWide()
                ? "1rem"
                : "calc(env(safe-area-inset-top, 0px) + var(--safe-top-extra, 0px) + 4.5rem)",
            }}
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
      {(session) => (
        <LoadedSessionChat
          session={session()}
          hostId={hostId()}
          detail={detail}
          onBack={props.onBack}
          onSegmentChange={props.onSegmentChange}
          embedded={props.embedded}
          onHeaderActions={props.onHeaderActions}
          onDetachFromProject={props.onDetachFromProject}
          onOpenInSessions={props.onOpenInSessions}
        />
      )}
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

function SessionActionsContent(props: {
  session: SessionSummary;
  hostId: string;
  segment: ChatSegment;
  artifacts: ArtifactSummary[];
  activeTerminalId: string | null;
  onSelectSegment: (next: ChatSegment) => void;
  onClose: () => void;
  onProjectDialog: (dialog: "create" | "attach") => void;
  onDelete: () => void;
  onPromote: () => void;
  onDetachFromProject?: () => void;
  onOpenInSessions?: () => void;
}) {
  const bp = useBreakpoint();
  const nav = useNavigation();
  const archived = () => props.session.archived_at != null;
  return (
    <div class="space-y-5" data-session-actions-content="true">
      <Show when={props.session.project_id || !archived()}>
        <div>
          <div class="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Project</div>
          <Show
            when={props.session.project_id}
            fallback={
              <div class="space-y-1.5">
                <button
                  type="button"
                  data-session-project-action="create"
                  onClick={() => {
                    props.onClose();
                    props.onProjectDialog("create");
                  }}
                  class="flex w-full cursor-pointer touch-manipulation items-center gap-2.5 rounded-xl border border-border/80 bg-background px-3 py-2.5 text-left text-xs font-semibold text-foreground hover:bg-accent active:bg-accent"
                >
                  <PhosphorIcon name="kanban" class="h-4 w-4 text-action" /> Create Project from this
                </button>
                <button
                  type="button"
                  data-session-project-action="attach"
                  onClick={() => {
                    props.onClose();
                    props.onProjectDialog("attach");
                  }}
                  class="flex w-full cursor-pointer touch-manipulation items-center gap-2.5 rounded-xl border border-border/80 bg-background px-3 py-2.5 text-left text-xs font-semibold text-foreground hover:bg-accent active:bg-accent"
                >
                  <PhosphorIcon name="plus" class="h-4 w-4 text-action" /> Attach to Project
                </button>
              </div>
            }
          >
            {(pid) => (
              <div class="space-y-2">
                <ProjectPill projectId={pid()} hostId={props.hostId} />
                <Show when={props.onOpenInSessions && !archived()}>
                  <UiButton
                    size="md"
                    variant="secondary"
                    class="w-full"
                    onClick={() => {
                      props.onClose();
                      props.onOpenInSessions?.();
                    }}
                  >
                    <PhosphorIcon name="arrow-square-out" class="h-3.5 w-3.5" /> Open in Sessions
                  </UiButton>
                </Show>
                <Show when={props.onDetachFromProject}>
                  <UiButton
                    size="md"
                    variant="outline"
                    class="w-full"
                    onClick={() => {
                      props.onClose();
                      props.onDetachFromProject?.();
                    }}
                  >
                    Detach from project
                  </UiButton>
                </Show>
              </div>
            )}
          </Show>
        </div>
      </Show>
      <Show when={!archived()}>
        <div>
          <div class="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Workspace</div>
          <div class="space-y-1.5">
            <For each={SEGMENTS}>
              {(seg) => (
                <Show when={seg.id !== "chat" || props.segment !== "chat"}>
                  <button
                    type="button"
                    data-drawer-action={seg.id}
                    onClick={() => {
                      props.onSelectSegment(seg.id);
                      props.onClose();
                    }}
                    class={[
                      "flex w-full cursor-pointer touch-manipulation items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors",
                      props.segment === seg.id && seg.id !== "chat"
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
                          <Show when={seg.id === "term" && props.activeTerminalId}>
                            <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-status-running" title="Shell running" />
                          </Show>
                        </div>
                        <div class="truncate text-[11px] text-muted-foreground">
                          {seg.id === "chat"
                            ? "Return to the agent conversation"
                            : seg.id === "diff"
                              ? "Inspect git changes & PR diff"
                              : props.activeTerminalId
                                ? "Live shell attached"
                                : "Open an interactive shell"}
                        </div>
                      </div>
                    </div>
                    <Show
                      when={props.segment === seg.id && seg.id !== "chat"}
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
      </Show>
      <ArtifactSection
        scope="session"
        artifacts={props.artifacts}
        onOpen={(artifact) => {
          props.onClose();
          nav.open(artifactDeepLink(artifact, props.hostId));
        }}
      />
      <Show
        when={bp.isWide()}
        fallback={
          <Show when={!archived()}>
            <div>
              <div class="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Permission mode</div>
              <PermissionModePicker session={props.session} hostId={props.hostId} />
            </div>
          </Show>
        }
      >
        <SessionMetadataContent
          session={props.session}
          hostId={props.hostId}
          onDelete={() => {
            props.onClose();
            props.onDelete();
          }}
          onPromote={() => {
            props.onClose();
            props.onPromote();
          }}
          onClose={() => props.onClose()}
        />
      </Show>
    </div>
  );
}

function LoadedSessionChat(props: {
  session: SessionSummary;
  hostId: string;
  detail: ReturnType<typeof useSessionDetail>;
  onBack?: () => void;
  onSegmentChange?: (segment: ChatSegment) => void;
  embedded?: boolean;
  onHeaderActions?: (render: () => JSX.Element) => () => void;
  onDetachFromProject?: () => void;
  onOpenInSessions?: () => void;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const nav = useNavigation();
  const bp = useBreakpoint();
  const { slots } = useFeatures();
  const hostId = () => props.hostId;
  const hostState = () => daemon.stateFor(hostId());
  const hostApi = () => daemon.apiFor(hostId());

  const [segment, setSegment] = createSignal<ChatSegment>("chat");
  const [diffMounted, setDiffMounted] = createSignal(false);
  const [diffTick, setDiffTick] = createSignal(0);
  const [termMounted, setTermMounted] = createSignal(false);
  const [infoOpen, setInfoOpen] = createSignal(false);
  const [actionsOpen, setActionsOpen] = createSignal(false);
  const [deleteOpen, setDeleteOpen] = createSignal(false);
  const [promoteOpen, setPromoteOpen] = createSignal(false);
  const [projectDialog, setProjectDialog] = createSignal<"create" | "attach" | null>(null);
  const [drawerDrag, setDrawerDrag] = createSignal<{ progress: number | null; settling: boolean }>({
    progress: null,
    settling: false,
  });
  const [openGroupId, setOpenGroupId] = createSignal<string | null>(null);
  const [lightboxUrl, setLightboxUrl] = createSignal<string | null>(null);
  const [creatingTerm, setCreatingTerm] = createSignal(false);
  const [localTerminalId, setLocalTerminalId] = createSignal<string | null>(null);
  const [dockHeight, setDockHeight] = createSignal(0);
  const [headerHeight, setHeaderHeight] = createSignal(0);

  const [rootEl, setRootEl] = createSignal<HTMLDivElement | null>(null);
  let dockEl: HTMLDivElement | undefined;
  let headerEl: HTMLElement | undefined;
  let cancelDrawerSwipe: (() => void) | undefined;
  let restoreQueuedIntoComposer: ((item: QueuedPrompt) => void) | null = null;
  const [queueBusy, setQueueBusy] = createSignal(false);
  // Last id seen while mounted: reading `props.session` in cleanup would read the parent
  // <Show>'s accessor after it has been disposed.
  let lastSessionId = "";

  const session = () => props.session;
  // Header actions outlive this component briefly when a session is removed/archived, so they
  // read the stable store by id instead of the disposed <Show> accessor.
  const headerSessionId = session().id;
  const headerHostId = hostId();
  const headerSession = () => {
    const st = daemon.stateFor(headerHostId);
    return (
      st.sessions.find((s) => s.id === headerSessionId) ??
      st.archivedSessions[headerSessionId] ??
      null
    );
  };
  const archived = () => session().archived_at != null;
  const model = sessionModel(session);
  const controls = useSessionControls(session, hostId);
  const contextPercent = createMemo(() => contextUsagePercent(session().usage ?? null));
  const chatWidth = useElementWidth(rootEl);
  const inlineActions = () =>
    bp.isWide() && (props.embedded || chatWidth() === 0 || chatWidth() >= CHAT_ACTIONS_INLINE_MIN_WIDTH);
  useHotkeys([
    {
      combo: "escape",
      allowInEditable: true,
      when: (e) =>
        !e.defaultPrevented &&
        actionsOpen() &&
        inlineActions() &&
        !document.querySelector('[role="dialog"], [role="listbox"], [role="menu"]'),
      handler: () => setActionsOpen(false),
    },
  ]);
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
  const linkedPrs = createMemo(() => hostState().prs.filter((p) => p.session_id === session().id));
  const linkedItems = createMemo(() =>
    hostState().routines.flatMap((r) => r.items).filter((i) => i.session_id === session().id && !i.dismissed),
  );
  // SessionDetail.artifacts is the source of truth; the watched global list (refreshed on
  // artifacts_changed) is merged in so newly published artifacts show up immediately.
  const [detailArtifacts, setDetailArtifacts] = createSignal<ArtifactSummary[]>([]);
  let artifactsSeq = 0;
  const loadSessionArtifacts = (id = session().id) => {
    const current = ++artifactsSeq;
    hostApi()
      .getSession(id, { limit: 0 })
      .then(
        (detail) => {
          if (current === artifactsSeq) setDetailArtifacts(detail.artifacts ?? []);
        },
        () => {},
      );
  };
  createEffect(
    () => ({ id: session().id, hid: hostId() }),
    ({ id }) => {
      artifactsSeq++;
      setDetailArtifacts([]);
      loadSessionArtifacts(id);
    },
  );
  onCleanup(
    daemon.onEvent((ev, evHostId) => {
      if (ev.type === "artifacts_changed" && evHostId === hostId()) loadSessionArtifacts();
    }),
  );
  const listedArtifacts = () => {
    const state = hostState() as { artifacts?: ArtifactSummary[] };
    return state.artifacts ?? [];
  };
  const sessionArtifacts = createMemo(() =>
    mergeArtifacts(
      detailArtifacts(),
      listedArtifacts().filter((artifact) => artifact.session_id === session().id),
    ),
  );
  const activeTerminalId = createMemo(
    () =>
      localTerminalId() ??
      session().terminal_id ??
      hostState().terminals.find((t) => t.session_id === session().id)?.id ??
      null,
  );
  const title = () => session().title || folderName(session().cwd);
  const turnActive = createMemo(() => ["running", "waiting_approval", "starting"].includes(session().status));
  const lastUserMessage = createMemo<Extract<TimelineItem, { type: "user_message" }> | null>(() => {
    const items = props.detail.timeline();
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item?.type === "user_message") return item;
    }
    return null;
  });

  async function runQueueAction(run: () => Promise<unknown>) {
    setQueueBusy(true);
    try {
      await run();
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setQueueBusy(false);
    }
  }

  const editQueuedPrompt = (item: QueuedPrompt) =>
    void runQueueAction(async () => {
      await hostApi().removeQueuedPrompt(session().id, item.id);
      restoreQueuedIntoComposer?.(item);
    });

  const removeQueuedPrompt = (item: QueuedPrompt) =>
    void runQueueAction(() => hostApi().removeQueuedPrompt(session().id, item.id));

  const retryLastPrompt = () => {
    const prev = lastUserMessage();
    if (!prev) return;
    stick.scrollToBottom(false);
    void runQueueAction(() =>
      hostApi().sendPrompt(session().id, {
        text: prev.text,
        images: prev.images?.map(({ data_b64, mime_type, name }) => ({ data_b64, mime_type, name })) ?? [],
        files:
          prev.files
            ?.filter((f) => Boolean(f.data_b64))
            .map(({ data_b64, mime_type, name, size }) => ({
              data_b64: data_b64 ?? "",
              mime_type,
              name,
              size,
            })) ?? [],
        front: true,
      }),
    );
  };

  const runNextQueued = () => {
    stick.scrollToBottom(false);
    void runQueueAction(() => hostApi().drainPromptQueue(session().id));
  };

  const clearQueuedPrompts = () =>
    void runQueueAction(() => hostApi().clearPromptQueue(session().id));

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
    const key = hostKey(hostId(), session().id);
    lastSessionId = key;
    setVisibleChatSession(seg === "chat" ? key : null);
  });
  onCleanup(() => {
    if (visibleChatSession() === lastSessionId) setVisibleChatSession(null);
  });

  const scrollSignature = createMemo(() => {
    const items = props.detail.timeline();
    const last = items[items.length - 1];
    const lastLen =
      last && "text" in last && typeof last.text === "string"
        ? last.text.length
        : last && "status" in last && typeof last.status === "string"
          ? `${last.status}:${last.raw_output ? 1 : 0}`
          : 0;
    return [
      items.length,
      lastLen,
      session().status,
      props.detail.queue().length,
      props.detail.approvals().length,
      props.detail.elicitations().length,
      props.detail.todos()?.items.length ?? 0,
      headerHeight(),
      dockHeight(),
    ].join(":");
  });

  const stick = useStickToBottom({
    active: () => segment() === "chat",
    trigger: scrollSignature,
    auto: () => !props.detail.hasNewer(),
  });

  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });

  // --- Timeline pagination ---

  let pendingOlderAnchor: {
    el: HTMLDivElement;
    height: number;
    scrollTop: number;
    pinned: boolean;
    firstCursor: string | null;
  } | null = null;

  function timelineFirstCursor(): string | null {
    const first = props.detail.timeline()[0];
    return first ? timelineItemCursor(first) : null;
  }

  async function loadOlderWithAnchor() {
    const el = stick.scrollElement();
    if (!el || pendingOlderAnchor || props.detail.loadingOlder() || !props.detail.hasOlder()) return;
    const anchor = {
      el,
      height: el.scrollHeight,
      scrollTop: el.scrollTop,
      pinned: stick.pinned(),
      firstCursor: timelineFirstCursor(),
    };
    pendingOlderAnchor = anchor;
    try {
      await props.detail.loadOlder();
    } finally {
      // If no older page landed (error/no change), don't keep the pending anchor around.
      setTimeout(() => {
        if (pendingOlderAnchor === anchor) pendingOlderAnchor = null;
      }, 0);
    }
  }

  // After older items prepend, adjust scrollTop by the added height so the visible message stays put.
  createEffect(
    () => ({ items: props.detail.timeline(), first: timelineFirstCursor() }),
    () => {
      const anchor = pendingOlderAnchor;
      if (!anchor) return;
      if (timelineFirstCursor() === anchor.firstCursor) return;
      pendingOlderAnchor = null;
      const { el, height, scrollTop, pinned } = anchor;
      if (!el.isConnected) return;
      if (pinned) {
        stick.scrollToBottom(false);
      } else {
        el.scrollTop = scrollTop + (el.scrollHeight - height);
        stick.syncFromDom();
      }
    },
  );

  function maybeLoadFromScroll() {
    const el = stick.scrollElement();
    if (!el || segment() !== "chat") return;
    if (
      el.scrollTop <= 160 &&
      props.detail.hasOlder() &&
      !props.detail.loadingOlder() &&
      !props.detail.olderError()
    ) {
      void loadOlderWithAnchor();
    }
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (
      distance <= 200 &&
      props.detail.hasNewer() &&
      !props.detail.loadingNewer() &&
      !props.detail.newerError()
    ) {
      void props.detail.loadNewer();
    }
  }

  // A page that doesn't fill the viewport would leave nothing to scroll; fetch the next page.
  let autoFillQueued = false;
  let autoFillAttempts = 0;
  let lastAutoFillKey = "";
  function autoFillIfNeeded() {
    autoFillQueued = false;
    if (disposed || segment() !== "chat") return;
    const el = stick.scrollElement();
    if (!el || el.clientHeight <= 0) return;
    if (el.scrollHeight > el.clientHeight + 4) return;
    const key = [
      props.detail.timeline().length,
      props.detail.olderError(),
      props.detail.newerError(),
      props.detail.loadingOlder(),
      props.detail.loadingNewer(),
      props.detail.hasOlder(),
      props.detail.hasNewer(),
    ].join(":");
    if (key === lastAutoFillKey) return;
    lastAutoFillKey = key;
    if (autoFillAttempts >= 10) return;
    if (props.detail.hasNewer() && !props.detail.loadingNewer() && !props.detail.newerError()) {
      autoFillAttempts++;
      void props.detail.loadNewer();
    } else if (props.detail.hasOlder() && !props.detail.loadingOlder() && !props.detail.olderError()) {
      autoFillAttempts++;
      void loadOlderWithAnchor();
    }
  }
  createEffect(
    () => ({
      count: props.detail.timeline().length,
      hasOlder: props.detail.hasOlder(),
      hasNewer: props.detail.hasNewer(),
      loadingOlder: props.detail.loadingOlder(),
      loadingNewer: props.detail.loadingNewer(),
      olderError: props.detail.olderError(),
      newerError: props.detail.newerError(),
    }),
    () => {
      if (autoFillQueued) return;
      autoFillQueued = true;
      queueMicrotask(() => {
        if (!disposed) autoFillIfNeeded();
      });
    },
  );

  // --- Bookmarked read position ---

  const BOOKMARK_DEBOUNCE_MS = 150;
  let bookmarkTimer: ReturnType<typeof setTimeout> | null = null;
  let bookmarkCursor: string | null = null;
  let trackedSessionId = session().id;
  let bookmarkSessionId = trackedSessionId;
  let bookmarkHostId = hostId();
  let suppressBookmarkScroll = false;

  function bottomVisibleCursor(): string | null {
    if (segment() !== "chat" || document.visibilityState === "hidden") return null;
    const root = rootEl();
    if (!root || !root.isConnected) return null;
    const el = stick.scrollElement();
    if (!el || el.clientHeight <= 0) return null;
    const scrollRect = el.getBoundingClientRect();
    if (scrollRect.height <= 0) return null;
    const top = scrollRect.top + Math.min(headerHeight(), scrollRect.height);
    const bottom = scrollRect.bottom - Math.min(dockHeight(), scrollRect.height);
    if (bottom <= top) return null;
    const nodes = el.querySelectorAll<HTMLElement>("[data-timeline-entry-cursor]");
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i]!;
      const rect = node.getBoundingClientRect();
      if (rect.bottom > top + 1 && rect.top < bottom - 1) {
        return node.dataset.timelineEntryCursor ?? null;
      }
    }
    return null;
  }

  function writeBookmark() {
    if (bookmarkCursor && bookmarkSessionId) {
      writeSessionBookmark(bookmarkHostId, bookmarkSessionId, bookmarkCursor);
    }
  }

  function flushBookmark() {
    if (bookmarkTimer !== null) {
      clearTimeout(bookmarkTimer);
      bookmarkTimer = null;
    }
    writeBookmark();
  }

  function trackBookmarkOnScroll() {
    if (suppressBookmarkScroll) return;
    if (segment() !== "chat" || document.visibilityState === "hidden") return;
    const cursor = bottomVisibleCursor();
    if (!cursor) return;
    bookmarkCursor = cursor;
    bookmarkSessionId = session().id;
    bookmarkHostId = hostId();
    if (bookmarkTimer !== null) clearTimeout(bookmarkTimer);
    bookmarkTimer = setTimeout(() => {
      bookmarkTimer = null;
      if (segment() !== "chat" || document.visibilityState === "hidden") return;
      writeBookmark();
    }, BOOKMARK_DEBOUNCE_MS);
  }

  function handleScroll() {
    stick.onScroll();
    maybeLoadFromScroll();
    trackBookmarkOnScroll();
  }

  const anchorEntryCursor = createMemo(() => {
    const anchor = props.detail.anchorCursor();
    if (!anchor) return null;
    const match = entries().find((entry) => timelineEntryContainsCursor(entry, anchor));
    return match ? timelineEntryCursor(match) : null;
  });

  let positionedAnchor: string | null = null;
  let anchorRaf: number | null = null;

  function positionBookmarkAnchor(): boolean {
    const anchor = props.detail.anchorCursor();
    if (!anchor || !props.detail.hasNewer()) return false;
    if (positionedAnchor === anchor) return true;
    const el = stick.scrollElement();
    const cursor = anchorEntryCursor();
    if (!el || !cursor) return false;
    const target = Array.from(el.querySelectorAll<HTMLElement>("[data-timeline-entry-cursor]")).find(
      (node) => node.dataset.timelineEntryCursor === cursor,
    );
    if (!target) return false;
    if (el.scrollHeight <= el.clientHeight) return false;
    const scrollRect = el.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const targetTop = targetRect.top - scrollRect.top + el.scrollTop;
    const paddingTop = parseFloat(getComputedStyle(el).paddingTop) || 0;
    suppressBookmarkScroll = true;
    el.scrollTop = Math.max(0, targetTop - paddingTop);
    stick.syncFromDom();
    stick.setPinned(false);
    positionedAnchor = anchor;
    setTimeout(() => {
      suppressBookmarkScroll = false;
    }, 60);
    return true;
  }

  createEffect(
    () => ({
      anchor: props.detail.anchorCursor(),
      newer: props.detail.hasNewer(),
      count: props.detail.timeline().length,
      entries: entries().length,
    }),
    ({ anchor }) => {
      if (!anchor || !props.detail.hasNewer()) return;
      if (positionedAnchor === anchor) return;
      if (positionBookmarkAnchor()) return;
      if (anchorRaf === null && typeof requestAnimationFrame !== "undefined") {
        anchorRaf = requestAnimationFrame(() => {
          anchorRaf = null;
          if (!disposed) positionBookmarkAnchor();
        });
      }
    },
  );
  onCleanup(() => {
    if (anchorRaf !== null && typeof cancelAnimationFrame !== "undefined") cancelAnimationFrame(anchorRaf);
    anchorRaf = null;
  });

  createEffect(
    () => session().id,
    (id) => {
      if (id === trackedSessionId) return;
      flushBookmark();
      trackedSessionId = id;
      bookmarkCursor = null;
      bookmarkTimer = null;
      bookmarkSessionId = id;
      bookmarkHostId = hostId();
      positionedAnchor = null;
      pendingOlderAnchor = null;
      autoFillAttempts = 0;
      lastAutoFillKey = "";
    },
  );

  onSettled(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushBookmark();
      else trackBookmarkOnScroll();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  });

  onCleanup(() => flushBookmark());

  async function jumpToLatest() {
    if (props.detail.hasNewer()) {
      await props.detail.jumpToLatest();
      stick.scrollToBottom(true);
    } else {
      stick.scrollToBottom(true);
    }
  }

  const renderTopbarActions = () => (
    <ChatTopbarActions
      open={actionsOpen()}
      onToggle={() => setActionsOpen((open) => !open)}
      usage={headerSession()?.usage}
      contextContent={() => {
        const current = headerSession();
        return current ? (
          <ContextUsageStats
            usage={current.usage ?? null}
            evalCostUsd={current.eval_cost_usd}
            evalCount={current.eval_count}
          />
        ) : null;
      }}
    />
  );

  if (props.embedded) {
    onSettled(() => props.onHeaderActions?.(renderTopbarActions));
  } else {
    useHeaderActions(renderTopbarActions);
  }

  onSettled(() => {
    const root = rootEl();
    if (!root) return;
    const swipe = attachDrawerSwipe(root, {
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
      const term = await hostApi().createTerminal({
        cwd: session().cwd,
        session_id: session().id,
        title: `${folderName(session().cwd)} shell`,
      });
      daemon.update((d) => upsertTerminal(d, term), hostId());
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
    <div
      ref={setRootEl}
      data-session-chat={session().id}
      data-archived={archived() ? "true" : undefined}
      data-actions-open={actionsOpen() && inlineActions() ? "true" : undefined}
      class="relative flex h-full min-h-0 bg-background"
    >
      <div data-chat-main="" class="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <header
        ref={headerEl}
        data-session-header=""
        class="pointer-events-none absolute inset-x-0 top-0 z-20 flex flex-col gap-1.5 px-2.5 pb-1"
        style={{ "padding-top": "calc(env(safe-area-inset-top, 0px) + var(--safe-top-extra, 0px) + 0.5rem)" }}
      >
        <div class="flex items-stretch gap-2">
          <Show when={!bp.isWide()}>
            <div class="pointer-events-auto h-[52px] w-[52px] shrink-0">
              <Show when={props.onBack || segment() !== "chat"}>
                <BackButton
                  onClick={() => (segment() !== "chat" ? selectSegment("chat") : props.onBack?.())}
                  label={segment() === "chat" ? "Back to sessions" : "Back to chat"}
                />
              </Show>
            </div>
          </Show>

          <div class="flex min-w-0 flex-1 justify-center">
            <Show when={!bp.isWide()}>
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
                  <Show when={segment() !== "chat"}>
                    <span class="shrink-0 font-medium text-foreground">{segment() === "diff" ? "Diff" : "Terminal"}</span>
                    <span class="shrink-0">·</span>
                  </Show>
                  <span class="shrink-0 font-mono text-foreground/85">{agentShortName(session().agent)}</span>
                  <span class="shrink-0">·</span>
                  <span class="shrink-0">{session().status}</span>
                  <Show when={session().paused}>
                    <Badge variant="warning">paused</Badge>
                  </Show>
                  <Show when={archived()}>
                    <Badge variant="secondary">archived</Badge>
                  </Show>
                </div>
              </button>
            </Show>
          </div>

          <Show when={!bp.isWide()}>
            <div class="pointer-events-auto h-[52px] w-[52px] shrink-0">
              <DrawerTriggerButton percent={contextPercent()} onClick={() => setActionsOpen(true)} />
            </div>
          </Show>
        </div>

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
                  onClick={() =>
                    nav.open(
                      isLocalHost(hostId())
                        ? { kind: "view", view: "prs", rest: [pr.id] }
                        : { kind: "view", view: "prs", rest: [pr.id], hostId: hostId() },
                    )
                  }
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
                  onClick={() =>
                    nav.open(
                      isLocalHost(hostId())
                        ? { kind: "view", view: "routines", rest: [item.routine_id] }
                        : { kind: "view", view: "routines", rest: [item.routine_id], hostId: hostId() },
                    )
                  }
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
              ref={stick.scrollRef}
              onScroll={handleScroll}
              onWheel={stick.onWheel}
              onTouchStart={stick.onTouchStart}
              class="scroll-touch min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3"
              style={{
                "padding-top": "calc(var(--chat-header-height, 0px) + 0.75rem)",
                "padding-bottom": "calc(var(--chat-dock-height, 0px) + 0.75rem)",
              }}
            >
              <div ref={stick.contentRef} class="mx-auto max-w-4xl space-y-3">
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
                      <Show when={!archived()}>
                        <UiButton variant="destructive" size="sm" onClick={() => setDeleteOpen(true)}>
                          Delete session
                        </UiButton>
                      </Show>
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

                <Show when={props.detail.hasOlder() || props.detail.loadingOlder() || props.detail.olderError()}>
                  <div
                    data-timeline-page="older"
                    class="flex flex-col items-center gap-1.5 py-1 text-xs text-muted-foreground"
                  >
                    <Show
                      when={!props.detail.loadingOlder()}
                      fallback={
                        <span role="status" data-timeline-loading="older">
                          Loading earlier messages…
                        </span>
                      }
                    >
                      <Show
                        when={props.detail.olderError()}
                        fallback={
                          <UiButton variant="secondary" size="sm" onClick={() => void loadOlderWithAnchor()}>
                            Load earlier messages
                          </UiButton>
                        }
                      >
                        {(err) => (
                          <div class="flex flex-col items-center gap-1.5">
                            <span class="text-status-error">{err()}</span>
                            <UiButton variant="secondary" size="sm" onClick={() => void loadOlderWithAnchor()}>
                              Retry
                            </UiButton>
                          </div>
                        )}
                      </Show>
                    </Show>
                  </div>
                </Show>

                <Show
                  when={entries().length > 0 || props.detail.queue().length > 0}
                  fallback={
                    <Show when={!props.detail.loading()} fallback={<ChatTimelineSkeleton />}>
                      <Show when={!props.detail.error()}>
                        <div data-chat-empty="" class="flex flex-col items-center justify-center gap-2 py-12 text-center">
                          <div class="rounded-full border border-border bg-card px-3 py-1 font-mono text-xs text-status-running">
                            {agentShortName(session().agent)}
                            <Show when={controls.mode()}>{(m) => <> · {modeName(m().options, m().current_value)}</>}</Show>
                          </div>
                          <div class="text-sm font-medium text-foreground">
                            {archived() ? "No messages recorded" : "Ready for your prompt"}
                          </div>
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

                <Show when={props.detail.hasNewer() || props.detail.loadingNewer() || props.detail.newerError()}>
                  <div
                    data-timeline-page="newer"
                    class="flex flex-col items-center gap-1.5 py-1 text-xs text-muted-foreground"
                  >
                    <Show
                      when={!props.detail.loadingNewer()}
                      fallback={
                        <span role="status" data-timeline-loading="newer">
                          Loading newer messages…
                        </span>
                      }
                    >
                      <Show
                        when={props.detail.newerError()}
                        fallback={
                          <UiButton variant="secondary" size="sm" onClick={() => void props.detail.loadNewer()}>
                            Load newer messages
                          </UiButton>
                        }
                      >
                        {(err) => (
                          <div class="flex flex-col items-center gap-1.5">
                            <span class="text-status-error">{err()}</span>
                            <UiButton variant="secondary" size="sm" onClick={() => void props.detail.loadNewer()}>
                              Retry
                            </UiButton>
                          </div>
                        )}
                      </Show>
                    </Show>
                  </div>
                </Show>

                <Show when={!archived() && session().status === "running" && props.detail.elicitations().length === 0}>
                  <div data-chat-working="" class="flex items-center gap-1.5 px-1 text-xs text-foreground/75">
                    <LeashLoader class="h-6 w-6" />
                    <span>Working…</span>
                  </div>
                </Show>

                <Show when={!archived()}>
                  <QueuedMessages
                    queue={props.detail.queue()}
                    turnActive={turnActive()}
                    canRetry={lastUserMessage() !== null}
                    busy={queueBusy()}
                    commands={commandNames()}
                    onEdit={editQueuedPrompt}
                    onRemove={removeQueuedPrompt}
                    onRetry={retryLastPrompt}
                    onRunNext={runNextQueued}
                    onClear={clearQueuedPrompts}
                    onOpenImage={setLightboxUrl}
                  />
                </Show>
              </div>
            </div>

            <Show when={!stick.pinned() || props.detail.hasNewer()}>
              <button
                type="button"
                onClick={() => void jumpToLatest()}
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
              class="absolute inset-0 backdrop-blur-[2px]"
              style={{
                "mask-image": "linear-gradient(to bottom, transparent 0px, black 20px, black 100%)",
                "-webkit-mask-image": "linear-gradient(to bottom, transparent 0px, black 20px, black 100%)",
              }}
            />
            <div
              class="absolute inset-0"
              style={{
                background:
                  "linear-gradient(to bottom, transparent 0px, var(--color-background) 20px, var(--color-background) 100%)",
              }}
            />
          </div>

          <div ref={dockEl} data-composer-dock="" class="absolute inset-x-0 bottom-0 z-20 flex flex-col">
            <Show
              when={!archived()}
              fallback={
                <div
                  data-chat-archived-banner=""
                  class="shrink-0 border-t border-border bg-card/95 px-4 py-3 text-center text-xs text-muted-foreground safe-bottom"
                >
                  This session is archived and read-only. Its history stays here for reference.
                </div>
              }
            >
              <Show when={props.detail.approvals().length > 0}>
                <div class="scroll-touch max-h-60 shrink-0 overflow-y-auto border-t border-accent-gold/40 bg-background/95 px-3 py-2">
                  <div class="mx-auto w-full max-w-4xl space-y-2">
                    <For each={props.detail.approvals()} keyed={(a) => a.request_id}>
                      {(approval) => <ApprovalCard approval={approval()} hostId={hostId()} />}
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
                    hostId={hostId()}
                    todos={props.detail.todos()}
                    controls={controls}
                    model={model}
                    onOpenImage={setLightboxUrl}
                    onSend={() => stick.scrollToBottom(false)}
                    onFocus={() => {
                      if (stick.pinned()) stick.scrollToBottom(false);
                    }}
                    onShiftTab={bp.isWide() ? () => void controls.cycleMode() : undefined}
                    onRegisterRestore={(fn) => {
                      restoreQueuedIntoComposer = fn;
                    }}
                  />
                }
              >
                {(elicitation) => (
                  <div class="shrink-0 border-t border-accent-gold/40 bg-background/95 px-3 py-2">
                    <div class="mx-auto w-full max-w-4xl">
                      <ElicitationCard elicitation={elicitation} hostId={hostId()} />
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
              get hostId() {
                return hostId();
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
                      <>
                        <LeashLoader class="h-5 w-5" />
                        Opening shell…
                      </>
                    ) : (
                      <>
                        <PhosphorIcon name="plus" class="h-3.5 w-3.5" /> Open shell here
                      </>
                    )}
                  </UiButton>
                </div>
              }
            >
              {(tid) => slots.renderTerminal({ get terminalId() { return tid(); }, get hostId() { return hostId(); } })}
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
      </div>

      <Show when={inlineActions()}>
        <ChatActionsPanel
          open={actionsOpen()}
          hostWidth={chatWidth}
          title={title()}
          eyebrow="Actions"
          onClose={() => setActionsOpen(false)}
        >
          <SessionActionsContent
            session={session()}
            hostId={hostId()}
            segment={segment()}
            artifacts={sessionArtifacts()}
            activeTerminalId={activeTerminalId()}
            onSelectSegment={selectSegment}
            onClose={() => setActionsOpen(false)}
            onProjectDialog={setProjectDialog}
            onDelete={() => setDeleteOpen(true)}
            onPromote={() => setPromoteOpen(true)}
            onDetachFromProject={props.onDetachFromProject}
            onOpenInSessions={props.onOpenInSessions}
          />
        </ChatActionsPanel>
      </Show>

      <ImageLightbox url={lightboxUrl()} onClose={() => setLightboxUrl(null)} />

      <SessionInfoOverlay
        session={session()}
        hostId={hostId()}
        open={infoOpen()}
        onOpenChange={setInfoOpen}
        onDelete={() => setDeleteOpen(true)}
        onPromote={() => setPromoteOpen(true)}
      />

      <SideDrawer
        open={actionsOpen() && !inlineActions()}
        onOpenChange={(open) => {
          setActionsOpen(open);
          if (!open) cancelDrawerSwipe?.();
        }}
        title="Actions"
        description={title()}
        dragOpenProgress={drawerDrag().progress}
        dragOpenSettling={drawerDrag().settling}
      >
        <SessionActionsContent
          session={session()}
          hostId={hostId()}
          segment={segment()}
          artifacts={sessionArtifacts()}
          activeTerminalId={activeTerminalId()}
          onSelectSegment={selectSegment}
          onClose={() => setActionsOpen(false)}
          onProjectDialog={setProjectDialog}
          onDelete={() => setDeleteOpen(true)}
          onPromote={() => setPromoteOpen(true)}
          onDetachFromProject={props.onDetachFromProject}
          onOpenInSessions={props.onOpenInSessions}
        />
      </SideDrawer>

      <DeleteSessionOverlay
        session={deleteOpen() ? session() : null}
        hostId={hostId()}
        onClose={() => setDeleteOpen(false)}
      />
      <CreateProjectOverlay
        open={projectDialog() === "create"}
        hostId={hostId()}
        onOpenChange={(open) => {
          if (!open) setProjectDialog(null);
        }}
        fromSessionId={session().id}
        onCreated={(detail, createdHostId) => {
          setProjectDialog(null);
          void daemon.refreshSessions(createdHostId);
          void daemon.refreshProjects(createdHostId);
          setActionsOpen(false);
          nav.open(projectHash(detail.project.id, createdHostId));
        }}
      />
      <AttachToProjectOverlay
        open={projectDialog() === "attach"}
        hostId={hostId()}
        onOpenChange={(open) => {
          if (!open) setProjectDialog(null);
        }}
        sessionId={session().id}
        onAttached={() => {
          setProjectDialog(null);
          void daemon.refreshSessions(hostId());
          void daemon.refreshProjects(hostId());
        }}
      />
      <Show when={slots.rooms}>
        <PromoteRoomOverlay
          session={promoteOpen() ? session() : null}
          hostId={hostId()}
          onClose={() => setPromoteOpen(false)}
        />
      </Show>
      <StepsOverlay group={openGroup()} onClose={() => setOpenGroupId(null)} />
    </div>
  );
}
