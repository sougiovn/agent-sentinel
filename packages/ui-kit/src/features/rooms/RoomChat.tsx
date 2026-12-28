import { For, Show, createEffect, createMemo, createSignal, onCleanup, onSettled } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useNavigation } from "../../app/navigation";
import { projectHash } from "../../app/route-selection";
import { useToasts } from "../../app/toasts";
import { LeashLoader } from "../../components/LeashLoader";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, UiButton, type ButtonVariant } from "../../components/primitives";
import { SideDrawer } from "../../components/SideDrawer";
import { useHeaderActions } from "../../components/chrome";
import { useDaemon, useRoomDetail } from "../../daemon/context";
import { normalizeHostId } from "../../daemon/hosts";
import type {
  ArtifactSummary,
  PendingApproval,
  PendingElicitation,
  RoomMemberSummary,
  RoomMessage,
  RoomSummary,
  SessionSummary,
} from "../../daemon/generated/protocol";
import { upsertTerminal } from "../../daemon/state";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { useHotkeys } from "../../hooks/useHotkeys";
import { useStickToBottom } from "../../hooks/useStickToBottom";
import { folderName } from "../../lib/format";
import { botColorStyle } from "../../lib/mentions";
import { approvalChoices, type ApprovalTone } from "../approvals/choices";
import { useOpenBotsManager } from "../bots/controller";
import type { ChatSegment } from "../chat/SessionChat";
import { ArtifactSection, artifactDeepLink, mergeArtifacts } from "../chat/ArtifactList";
import {
  CHAT_ACTIONS_INLINE_MIN_WIDTH,
  ChatActionsPanel,
  ChatTopbarActions,
  useElementWidth,
} from "../chat/ChatActions";
import { DrawerTriggerButton } from "../chat/SessionInfo";
import { ChatTimelineSkeleton, ImageLightbox } from "../chat/timeline";
import { useFeatures } from "../context";
import { ElicitationCard } from "../elicitations/ElicitationCard";
import { AttachToProjectOverlay, CreateProjectOverlay, ProjectPill } from "../projects/ProjectDialogs";
import { DeleteRoomOverlay } from "../sessions/DeleteSessionOverlay";
import { RoomComposer } from "./RoomComposer";
import {
  HopPicker,
  RoomContextUsageContent,
  RoomInfoOverlay,
  aggregateRoomUsage,
  roomTitle,
  useRoomActions,
} from "./RoomInfo";
import { LiveStreamBubble, RoomMessageBubble } from "./RoomMessageBubble";

const SEGMENTS: Array<{ id: ChatSegment; label: string }> = [
  { id: "chat", label: "Chat" },
  { id: "diff", label: "Diff" },
  { id: "term", label: "Term" },
];

const TONE_VARIANT: Record<ApprovalTone, ButtonVariant> = {
  allow: "success",
  reject: "destructive",
  neutral: "secondary",
};

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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

function RoomActionsContent(props: {
  room: RoomSummary;
  hostId: string;
  segment: ChatSegment;
  artifacts: ArtifactSummary[];
  activeTerminalId: string | null;
  busy: boolean;
  actions: ReturnType<typeof useRoomActions>;
  onSelectSegment: (next: ChatSegment) => void;
  onClose: () => void;
  onProjectDialog: (dialog: "create" | "attach") => void;
  onOpenInfo: (add?: boolean) => void;
  onOpenBotsManager: () => void;
  onDelete: () => void;
  onDetachFromProject?: () => void;
  onOpenInSessions?: () => void;
}) {
  const nav = useNavigation();
  const archived = () => props.room.archived_at != null;
  return (
    <div data-room-actions-content="" class="space-y-5">
      <Show when={props.room.project_id || !archived()}>
        <div>
          <div class="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Project</div>
          <Show
            when={props.room.project_id}
            fallback={
              <div class="space-y-1.5">
                <button
                  type="button"
                  data-room-project-action="create"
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
                  data-room-project-action="attach"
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
      <Show
        when={!archived()}
        fallback={
          <div class="space-y-2 rounded-xl border border-border bg-background p-3 text-xs">
            <div class="text-[10px] uppercase tracking-wide text-muted-foreground">Working directory</div>
            <div class="break-all font-mono text-[11px] text-foreground">{props.room.cwd}</div>
            <div class="flex flex-wrap items-center gap-1.5 border-t border-border/70 pt-2">
              <Badge variant="secondary">archived</Badge>
              <Badge variant="secondary">
                {props.room.members.length} bot{props.room.members.length === 1 ? "" : "s"}
              </Badge>
            </div>
          </div>
        }
      >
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
                        <div class="text-xs font-semibold text-foreground">
                          {seg.id === "chat" ? "Back to chat" : seg.id === "diff" ? "View diff" : "Terminal"}
                        </div>
                        <div class="truncate text-[11px] text-muted-foreground">
                          {seg.id === "chat"
                            ? "Return to the group chat"
                            : seg.id === "diff"
                              ? "Inspect the folder's changes"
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
        <div>
          <div class="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Max bot-to-bot hops</div>
          <HopPicker
            room={props.room}
            busy={props.actions.busy()}
            onPick={(n) => void props.actions.update({ max_bot_hops: n })}
          />
        </div>

        <div class="space-y-2">
          <div class="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Room controls</div>
          <Show when={props.busy}>
            <UiButton
              variant="destructive"
              size="lg"
              class="w-full"
              disabled={props.actions.busy()}
              onClick={() => {
                props.onClose();
                void props.actions.stop();
              }}
            >
              Stop all active bots
            </UiButton>
          </Show>
          <UiButton
            variant="secondary"
            size="lg"
            class="w-full"
            onClick={() => {
              props.onClose();
              props.onOpenInfo(true);
            }}
          >
            + Add / manage room bots
          </UiButton>
          <UiButton
            variant="outline"
            size="lg"
            class="w-full"
            onClick={() => {
              props.onClose();
              props.onOpenBotsManager();
            }}
          >
            Edit bot personas
          </UiButton>
          <UiButton
            variant="secondary"
            size="lg"
            class="w-full"
            disabled={props.actions.busy()}
            onClick={() => void props.actions.update({ paused: !props.room.paused })}
          >
            {props.room.paused ? "Resume room" : "Pause room"}
          </UiButton>
          <UiButton
            variant="destructive"
            size="lg"
            class="w-full"
            onClick={() => {
              props.onClose();
              props.onDelete();
            }}
          >
            Delete room
          </UiButton>
        </div>
      </Show>
      <ArtifactSection
        scope="room"
        artifacts={props.artifacts}
        onOpen={(artifact) => {
          props.onClose();
          nav.open(artifactDeepLink(artifact, props.hostId));
        }}
      />
    </div>
  );
}

function RoomApprovalCard(props: { roomId: string; hostId: string; approval: PendingApproval; member: RoomMemberSummary | null }) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [busy, setBusy] = createSignal(false);
  const style = () => botColorStyle(props.member?.color);

  async function decide(optionId: string | null) {
    setBusy(true);
    try {
      await daemon
        .apiFor(props.hostId)
        .resolveApproval(props.approval.session_id, props.approval.request_id, { option_id: optionId });
      // Room approvals live in the room detail, which no event updates.
      await daemon.loadRoom(props.roomId, props.hostId);
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-room-approval={props.approval.request_id} class="space-y-2 rounded-xl border border-accent-gold/55 bg-accent-gold-soft/45 p-3 shadow-lg">
      <div class="flex min-w-0 items-center gap-1.5">
        <Badge variant="warning">Approval needed</Badge>
        <Show when={props.member}>
          {(m) => (
            <span class={`inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 font-mono text-[10px] ${style().badge}`}>
              <span>{m().avatar}</span>
              <span>@{m().handle}</span>
            </span>
          )}
        </Show>
      </div>
      <div class="break-words text-sm font-semibold text-foreground">{props.approval.title}</div>
      <div class="flex flex-wrap gap-2">
        <For each={approvalChoices(props.approval)}>
          {(choice) => (
            <UiButton
              variant={TONE_VARIANT[choice.tone]}
              size="md"
              class="min-w-[96px] flex-1"
              disabled={busy()}
              onClick={() => void decide(choice.optionId)}
            >
              {choice.label}
            </UiButton>
          )}
        </For>
      </div>
    </div>
  );
}

/**
 * A room's group chat with its diff and terminal one tap away; reads everything from the store.
 * Matches session chat: wide screens have no floating title/segment pills (diff and terminal
 * live in the actions drawer); narrow screens keep the floating header and actions drawer.
 */
export function RoomChat(props: {
  roomId: string;
  hostId?: string;
  /** Back to the list; shown on narrow screens, where the chat is pushed over it. */
  onBack?: () => void;
  /** The diff and terminal own horizontal swipes, so a parent swipe-back should stand down. */
  onSegmentChange?: (segment: ChatSegment) => void;
  embedded?: boolean;
  onHeaderActions?: (render: () => JSX.Element) => () => void;
  onDetachFromProject?: () => void;
  onOpenInSessions?: () => void;
}) {
  const hostId = () => normalizeHostId(props.hostId);
  const room = useRoomDetail(() => props.roomId, hostId);
  const bp = useBreakpoint();
  return (
    <Show
      when={room.room()}
      fallback={
        <div data-room-chat={props.roomId} class="relative flex h-full min-h-0 flex-col bg-background">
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
                  <span class="text-sm font-semibold text-muted-foreground">Room</span>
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
            <ChatTimelineSkeleton />
          </div>
        </div>
      }
    >
      {(rm) => (
        <LoadedRoomChat
          room={rm()}
          hostId={hostId()}
          detail={room}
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

function LoadedRoomChat(props: {
  room: RoomSummary;
  hostId: string;
  detail: ReturnType<typeof useRoomDetail>;
  onBack?: () => void;
  onSegmentChange?: (segment: ChatSegment) => void;
  embedded?: boolean;
  onHeaderActions?: (render: () => JSX.Element) => () => void;
  onDetachFromProject?: () => void;
  onOpenInSessions?: () => void;
}) {
  const daemon = useDaemon();
  const nav = useNavigation();
  const toasts = useToasts();
  const bp = useBreakpoint();
  const { slots } = useFeatures();
  const openBotsManager = useOpenBotsManager();
  const hostId = () => props.hostId;
  const hostState = () => daemon.stateFor(hostId());
  const actions = useRoomActions(() => props.room, hostId);

  const [segment, setSegment] = createSignal<ChatSegment>("chat");
  const [diffMounted, setDiffMounted] = createSignal(false);
  const [diffTick, setDiffTick] = createSignal(0);
  const [termMounted, setTermMounted] = createSignal(false);
  const [infoOpen, setInfoOpen] = createSignal(false);
  const [infoAdd, setInfoAdd] = createSignal(false);
  const [drawerOpen, setDrawerOpen] = createSignal(false);
  const [deleteOpen, setDeleteOpen] = createSignal(false);
  const [projectDialog, setProjectDialog] = createSignal<"create" | "attach" | null>(null);
  const [replyTo, setReplyTo] = createSignal<RoomMessage | null>(null);
  const [lightboxUrl, setLightboxUrl] = createSignal<string | null>(null);
  const [creatingTerm, setCreatingTerm] = createSignal(false);
  const [localTerminalId, setLocalTerminalId] = createSignal<string | null>(null);
  const [dockHeight, setDockHeight] = createSignal(0);
  const [headerHeight, setHeaderHeight] = createSignal(0);
  const [rootEl, setRootEl] = createSignal<HTMLDivElement | null>(null);
  let dockEl: HTMLDivElement | undefined;
  let headerEl: HTMLElement | undefined;

  const room = () => props.room;
  // Header actions outlive this component briefly when a room is removed/archived, so they
  // read the stable store by id instead of the disposed <Show> accessor.
  const headerRoomId = room().id;
  const headerHostId = hostId();
  const headerRoom = () => {
    const st = daemon.stateFor(headerHostId);
    return (
      st.rooms.find((r) => r.id === headerRoomId) ??
      st.roomDetails[headerRoomId]?.room ??
      null
    );
  };
  const headerRoomUsage = () => {
    const current = headerRoom();
    return current ? aggregateRoomUsage(current) : null;
  };
  const archived = () => room().archived_at != null;
  const roomArtifacts = createMemo(() => {
    const state = hostState() as { artifacts?: ArtifactSummary[] };
    return mergeArtifacts(
      props.detail.detail()?.artifacts ?? [],
      (state.artifacts ?? []).filter((artifact) => artifact.room_id === room().id),
    );
  });
  onCleanup(
    daemon.onEvent((ev, evHostId) => {
      // Room details aren't refreshed by the reducer; refetch the room's artifacts on changes.
      if (ev.type === "artifacts_changed" && evHostId === hostId()) void props.detail.reload();
    }),
  );
  const roomUsage = createMemo(() => aggregateRoomUsage(room()));
  const chatWidth = useElementWidth(rootEl);
  const inlineActions = () =>
    bp.isWide() && (props.embedded || chatWidth() === 0 || chatWidth() >= CHAT_ACTIONS_INLINE_MIN_WIDTH);
  useHotkeys([
    {
      combo: "escape",
      allowInEditable: true,
      when: (e) =>
        !e.defaultPrevented &&
        drawerOpen() &&
        inlineActions() &&
        !document.querySelector('[role="dialog"], [role="listbox"], [role="menu"]'),
      handler: () => setDrawerOpen(false),
    },
  ]);
  const messages = createMemo(() => props.detail.detail()?.messages ?? []);
  const approvals = createMemo(() => {
    const memberSessions = new Set(room().members.map((m) => m.session_id));
    return Object.values(hostState().approvals)
      .flat()
      .filter((a) => memberSessions.has(a.session_id))
      .sort((a, b) => a.created_at_ms - b.created_at_ms);
  });
  const elicitations = createMemo(() => {
    const byId = new Map<string, PendingElicitation>();
    for (const e of props.detail.detail()?.elicitations ?? []) byId.set(e.request_id, e);
    const memberSessions = new Set(room().members.map((m) => m.session_id));
    for (const list of Object.values(hostState().elicitations)) {
      for (const e of list ?? []) if (memberSessions.has(e.session_id)) byId.set(e.request_id, e);
    }
    return [...byId.values()].sort((a, b) => a.created_at_ms - b.created_at_ms);
  });
  const loaded = () => props.detail.detail() !== null;
  const stream = () => props.detail.liveStream();
  const memberByHandle = createMemo(() => new Map(room().members.map((m) => [m.handle, m])));
  const memberBySession = createMemo(() => new Map(room().members.map((m) => [m.session_id, m])));
  const messageById = createMemo(() => new Map(messages().map((m) => [m.id, m])));
  const multiBot = () => room().members.length > 1;
  const busy = () => Boolean(room().active_handle) || room().queued_handles.length > 0;
  const cwd = () => room().worktree_path || room().cwd;
  const activeTerminalId = createMemo(
    () => localTerminalId() ?? hostState().terminals.find((t) => t.cwd === cwd() || t.cwd === room().cwd)?.id ?? null,
  );
  // The diff slot takes a session; a room's diff is its folder, seen through its first member.
  const diffSession = createMemo(
    () =>
      ({
        ...(hostState().sessions.find((s) => s.id === room().members[0]?.session_id) ?? {}),
        id: room().members[0]?.session_id ?? room().id,
        title: roomTitle(room()),
        cwd: cwd(),
      }) as SessionSummary,
  );

  function selectSegment(next: ChatSegment) {
    if (next === "diff") {
      if (diffMounted()) setDiffTick((n) => n + 1);
      else setDiffMounted(true);
    }
    if (next === "term") setTermMounted(true);
    setSegment(next);
  }

  createEffect(segment, (seg) => void props.onSegmentChange?.(seg));

  const scrollSignature = createMemo(
    () =>
      `${messages().length}:${stream()?.text.length ?? 0}:${approvals().length}:${elicitations().length}:${room().active_handle ?? ""}:${room().handoff_paused ? 1 : 0}:${headerHeight()}:${dockHeight()}`,
  );
  const stick = useStickToBottom({
    active: () => segment() === "chat",
    trigger: scrollSignature,
  });

  const renderTopbarActions = () => (
    <ChatTopbarActions
      open={drawerOpen()}
      onToggle={() => setDrawerOpen((open) => !open)}
      usage={headerRoomUsage() ?? undefined}
      contextContent={() => {
        const current = headerRoom();
        return current ? <RoomContextUsageContent room={current} /> : null;
      }}
    />
  );

  if (props.embedded) {
    onSettled(() => props.onHeaderActions?.(renderTopbarActions));
  } else {
    useHeaderActions(renderTopbarActions);
  }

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

  function jumpTo(msgId: string) {
    document.getElementById(`room-msg-${msgId}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  async function openShell() {
    setCreatingTerm(true);
    try {
      const term = await daemon.apiFor(hostId()).createTerminal({ cwd: cwd(), title: `${roomTitle(room())} shell` });
      daemon.update((d) => upsertTerminal(d, term), hostId());
      setLocalTerminalId(term.id);
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setCreatingTerm(false);
    }
  }

  function openInfo(add = false) {
    setInfoAdd(add);
    setInfoOpen(true);
  }

  const panelClass = (id: ChatSegment) =>
    segment() === id ? "relative flex h-full w-full min-h-0 min-w-0 max-w-full flex-1 flex-col overflow-hidden" : "hidden";

  const statusDot = () =>
    room().active_handle ? "bg-status-running animate-pulse" : room().paused ? "bg-status-waiting" : "bg-status-idle";

  return (
    <div
      ref={setRootEl}
      data-room-chat={room().id}
      data-archived={archived() ? "true" : undefined}
      data-actions-open={drawerOpen() && inlineActions() ? "true" : undefined}
      class="relative flex h-full min-h-0 bg-background"
    >
      <div data-chat-main="" class="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <header
        ref={headerEl}
        data-room-header=""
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
                onClick={() => openInfo()}
                data-room-title-trigger=""
                aria-label="Open room members and settings"
                class="pointer-events-auto flex h-[52px] w-full max-w-md min-w-0 cursor-pointer touch-manipulation flex-col items-center justify-center rounded-full border border-border bg-card/95 px-4 text-center shadow-2xl backdrop-blur-sm transition-colors hover:bg-card active:bg-accent"
              >
                <div class="flex max-w-full min-w-0 items-center justify-center gap-1.5">
                  <span class={`h-2 w-2 shrink-0 rounded-full ${statusDot()}`} />
                  <h1 class="truncate text-sm font-semibold text-foreground">{roomTitle(room())}</h1>
                  <PhosphorIcon name="caret-down" class="h-3 w-3 shrink-0 text-muted-foreground" />
                </div>
                <div class="mt-0.5 flex max-w-full min-w-0 items-center justify-center gap-1.5 text-[11px] leading-4 text-muted-foreground">
                  <Show when={segment() !== "chat"}>
                    <span class="shrink-0 font-medium text-foreground">{segment() === "diff" ? "Diff" : "Terminal"}</span>
                    <span class="shrink-0">·</span>
                  </Show>
                  <span class="shrink-0">
                    {room().members.length} bot{room().members.length === 1 ? "" : "s"}
                  </span>
                  <span class="shrink-0">·</span>
                  <Show when={archived()} fallback={
                    <Show when={room().active_handle} fallback={<span class="truncate">{room().paused ? "paused" : "serial"}</span>}>
                      {(h) => <span class="truncate font-mono text-status-running">@{h()} running</span>}
                    </Show>
                  }>
                    <Badge variant="secondary">archived</Badge>
                  </Show>
                  <Show when={room().worktree_branch}>
                    {(branch) => (
                      <span class="hidden truncate font-mono text-action lg:inline">
                        · <PhosphorIcon name="git-branch" class="inline h-3 w-3" /> {branch()}
                      </span>
                    )}
                  </Show>
                </div>
              </button>
            </Show>
          </div>

          <Show when={!bp.isWide()}>
            <div class="pointer-events-auto h-[52px] w-[52px] shrink-0">
              <DrawerTriggerButton percent={null} onClick={() => setDrawerOpen(true)} />
            </div>
          </Show>
        </div>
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
              onScroll={stick.onScroll}
              onWheel={stick.onWheel}
              onTouchStart={stick.onTouchStart}
              class="scroll-touch min-h-0 flex-1 overflow-y-auto px-3 py-3"
              style={{
                "padding-top": "calc(var(--chat-header-height, 0px) + 0.75rem)",
                "padding-bottom": "calc(var(--chat-dock-height, 0px) + 0.75rem)",
              }}
            >
              <div ref={stick.contentRef} data-room-log="" class="mx-auto max-w-4xl space-y-3">
                <Show
                  when={messages().length > 0 || stream() !== null}
                  fallback={
                    <Show when={loaded()} fallback={<ChatTimelineSkeleton />}>
                      <div data-room-empty="" class="flex flex-col items-center justify-center gap-2.5 py-12 text-center">
                        <div class="flex flex-wrap items-center justify-center gap-1.5">
                          <For each={room().members} keyed={(m) => m.handle}>
                            {(m) => (
                              <span class={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-mono text-xs ${botColorStyle(m().color).badge}`}>
                                <span>{m().avatar}</span>
                                <span>@{m().handle}</span>
                              </span>
                            )}
                          </For>
                        </div>
                        <div class="text-sm font-semibold text-foreground">
                          {archived()
                            ? "No messages recorded"
                            : room().members.length === 0
                              ? "Add bots to start collaborating"
                              : "Tag a @bot to start"}
                        </div>
                        <Show when={!archived()}>
                          <div class="max-w-xs text-xs text-muted-foreground">
                            {multiBot()
                              ? "Untagged messages stay quiet as room notes. Tag @handle to wake a bot, or reply to one of its messages."
                              : "Send a message, or add more bots from the room header."}
                          </div>
                          <Show when={room().members.length === 0}>
                            <UiButton size="md" onClick={() => openInfo(true)}>
                              + Add bots to room
                            </UiButton>
                          </Show>
                        </Show>
                      </div>
                    </Show>
                  }
                >
                  <For each={messages()} keyed={(m) => m.id}>
                    {(msg) => (
                      <RoomMessageBubble
                        message={msg()}
                        member={msg().sender_handle ? (memberByHandle().get(msg().sender_handle!) ?? null) : null}
                        members={room().members}
                        replyTarget={msg().reply_to_msg_id ? (messageById().get(msg().reply_to_msg_id!) ?? null) : null}
                        multiBot={multiBot()}
                        onReply={archived() ? undefined : setReplyTo}
                        onJumpTo={jumpTo}
                        onOpenImage={setLightboxUrl}
                      />
                    )}
                  </For>
                  <Show when={!archived() ? stream() : null}>
                    {(s) => (
                      <LiveStreamBubble
                        stream={s()}
                        member={memberByHandle().get(s().handle) ?? null}
                        members={room().members}
                      />
                    )}
                  </Show>
                </Show>

                <Show when={!archived() && room().queued_handles.length > 0}>
                  <div data-room-queue="" class="flex flex-wrap items-center gap-1.5 rounded-xl border border-accent-gold/40 bg-accent-gold-soft/40 px-3 py-2 text-xs">
                    <span class="text-muted-foreground">Next in turn:</span>
                    <For each={room().queued_handles}>
                      {(h) => <span class="rounded bg-accent-gold-soft px-1.5 py-0.5 font-mono text-[11px] text-action">@{h}</span>}
                    </For>
                  </div>
                </Show>

                <Show when={!archived() ? room().handoff_paused : null}>
                  {(pause) => (
                    <div data-room-handoff-paused="" class="space-y-2 rounded-xl border border-status-waiting/45 bg-status-waiting/10 p-3">
                      <div class="flex items-center justify-between gap-2">
                        <Badge variant="warning">Auto-handoff paused</Badge>
                        <span class="font-mono text-[11px] text-status-waiting">
                          {pause().hop_count} / {room().max_bot_hops} hops
                        </span>
                      </div>
                      <div class="text-xs text-foreground">
                        Waiting to notify {pause().pending_handles.map((h) => `@${h}`).join(", ")}. Continue grants another{" "}
                        {room().max_bot_hops} bot turns.
                      </div>
                      <div class="flex gap-2">
                        <UiButton size="sm" disabled={actions.busy()} onClick={() => void actions.continueHandoff()}>
                          Continue (+{room().max_bot_hops} hops)
                        </UiButton>
                        <UiButton variant="secondary" size="sm" disabled={actions.busy()} onClick={() => void actions.stop()}>
                          Dismiss
                        </UiButton>
                      </div>
                    </div>
                  )}
                </Show>
              </div>
            </div>
            <Show when={!stick.pinned()}>
              <button
                type="button"
                onClick={() => stick.scrollToBottom(true)}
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
                  data-room-archived-banner=""
                  class="shrink-0 border-t border-border bg-card/95 px-4 py-3 text-center text-xs text-muted-foreground safe-bottom"
                >
                  This room is archived and read-only. Its history stays here for reference.
                </div>
              }
            >
              <Show when={approvals().length > 0}>
                <div class="scroll-touch max-h-60 shrink-0 overflow-y-auto border-t border-accent-gold/40 bg-background/95 px-3 py-2">
                  <div class="mx-auto w-full max-w-4xl space-y-2">
                    <For each={approvals()} keyed={(a) => a.request_id}>
                      {(a) => <RoomApprovalCard roomId={room().id} hostId={hostId()} approval={a()} member={memberBySession().get(a().session_id) ?? null} />}
                    </For>
                  </div>
                </div>
              </Show>

              <Show
                keyed
                when={elicitations()[0] ?? null}
                fallback={
                  <RoomComposer
                    room={room()}
                    hostId={hostId()}
                    replyTo={replyTo()}
                    onCancelReply={() => setReplyTo(null)}
                    onOpenImage={setLightboxUrl}
                    onSend={() => stick.scrollToBottom(false)}
                  />
                }
              >
                {(elicitation) => (
                  <div class="shrink-0 border-t border-accent-gold/40 bg-background/95 px-3 py-2">
                    <div class="mx-auto w-full max-w-4xl">
                      <ElicitationCard elicitation={elicitation} hostId={hostId()} />
                      <Show when={elicitations().length > 1}>
                        <div class="mt-1 text-center text-[11px] text-muted-foreground">
                          {elicitations().length - 1} more question{elicitations().length - 1 === 1 ? "" : "s"} waiting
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
                return diffSession();
              },
              get hostId() {
                return hostId();
              },
              prId: null,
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
                    Start an interactive shell inside <span class="font-mono text-foreground">{folderName(cwd())}</span>.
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
              {(tid) =>
                slots.renderTerminal({
                  get terminalId() {
                    return tid();
                  },
                  get hostId() {
                    return hostId();
                  },
                })
              }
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
          open={drawerOpen()}
          hostWidth={chatWidth}
          title={roomTitle(room())}
          eyebrow="Actions"
          onClose={() => setDrawerOpen(false)}
        >
          <RoomActionsContent
            room={room()}
            hostId={hostId()}
            segment={segment()}
            artifacts={roomArtifacts()}
            activeTerminalId={activeTerminalId()}
            busy={busy()}
            actions={actions}
            onSelectSegment={selectSegment}
            onClose={() => setDrawerOpen(false)}
            onProjectDialog={setProjectDialog}
            onOpenInfo={openInfo}
            onOpenBotsManager={() => openBotsManager(hostId())}
            onDelete={() => setDeleteOpen(true)}
            onDetachFromProject={props.onDetachFromProject}
            onOpenInSessions={props.onOpenInSessions}
          />
        </ChatActionsPanel>
      </Show>

      <ImageLightbox url={lightboxUrl()} onClose={() => setLightboxUrl(null)} />

      <RoomInfoOverlay room={room()} hostId={hostId()} open={infoOpen()} onOpenChange={setInfoOpen} addOpen={infoAdd()} />

      <SideDrawer
        open={drawerOpen() && !inlineActions()}
        onOpenChange={setDrawerOpen}
        title="Room actions"
        description={roomTitle(room())}
      >
        <RoomActionsContent
          room={room()}
          hostId={hostId()}
          segment={segment()}
          artifacts={roomArtifacts()}
          activeTerminalId={activeTerminalId()}
          busy={busy()}
          actions={actions}
          onSelectSegment={selectSegment}
          onClose={() => setDrawerOpen(false)}
          onProjectDialog={setProjectDialog}
          onOpenInfo={openInfo}
          onOpenBotsManager={() => openBotsManager(hostId())}
          onDelete={() => setDeleteOpen(true)}
          onDetachFromProject={props.onDetachFromProject}
          onOpenInSessions={props.onOpenInSessions}
        />
      </SideDrawer>

      <DeleteRoomOverlay room={deleteOpen() ? room() : null} hostId={hostId()} onClose={() => setDeleteOpen(false)} />
      <CreateProjectOverlay
        open={projectDialog() === "create"}
        hostId={hostId()}
        onOpenChange={(open) => {
          if (!open) setProjectDialog(null);
        }}
        fromRoomId={room().id}
        onCreated={(detail, createdHostId) => {
          setProjectDialog(null);
          void daemon.refreshRooms(createdHostId);
          void daemon.refreshProjects(createdHostId);
          setDrawerOpen(false);
          nav.open(projectHash(detail.project.id, createdHostId));
        }}
      />
      <AttachToProjectOverlay
        open={projectDialog() === "attach"}
        hostId={hostId()}
        onOpenChange={(open) => {
          if (!open) setProjectDialog(null);
        }}
        roomId={room().id}
        onAttached={() => {
          setProjectDialog(null);
          void daemon.refreshRooms(hostId());
          void daemon.refreshProjects(hostId());
        }}
      />
    </div>
  );
}
