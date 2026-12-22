import { For, Match, Show, Switch, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useNavigation } from "../../app/navigation";
import { useToasts } from "../../app/toasts";
import { AgentIcon } from "../../components/AgentIcon";
import { BottomSheet } from "../../components/BottomSheet";
import { ExternalLink } from "../../components/links";
import { LeashLoader } from "../../components/LeashLoader";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, UiButton } from "../../components/primitives";
import { SideDrawer } from "../../components/SideDrawer";
import { SwipeBackView } from "../../components/SwipeBackView";
import { useDaemon } from "../../daemon/context";
import type { ProjectDetail, ProjectRoomNode, ProjectSessionNode } from "../../daemon/generated/protocol";
import { errorMessage, formatRelativeTime, repoGroupFromPrId, sessionStatusVariant } from "../../lib/format";
import { SessionChat } from "../chat/SessionChat";
import { useFeatures } from "../context";
import { isPrWatchPaused, prLifecycleOf } from "../prs/grouping";
import {
  prsForRepo,
  projectNodeKey,
  projectRoomTitle,
  projectSessionTitle,
  type ProjectNodeRef,
} from "./grouping";

interface PanelWidthSpec {
  storageKey: string;
  minWidth: number;
  minLeft: number;
  maxWidth: number;
  maxRatio: number;
  fallbackMaxWidth: number;
  defaultRatio: number;
  defaultMin: number;
  defaultMax: number;
}

const NODE_PANEL_SPEC: PanelWidthSpec = {
  storageKey: "leash_project_node_panel_width",
  minWidth: 280,
  minLeft: 320,
  maxWidth: 640,
  maxRatio: 0.55,
  fallbackMaxWidth: 480,
  defaultRatio: 0.38,
  defaultMin: 300,
  defaultMax: 420,
};

const CHAT_PANEL_SPEC: PanelWidthSpec = {
  storageKey: "leash_project_chat_panel_width",
  minWidth: 340,
  minLeft: 260,
  maxWidth: 900,
  maxRatio: 0.75,
  fallbackMaxWidth: 640,
  defaultRatio: 0.52,
  defaultMin: 420,
  defaultMax: 560,
};

const PANEL_EASE = "duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]";
const PANEL_EXIT_MS = 300;

function readSavedWidth(storageKey: string): number | null {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw === null) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function writeSavedWidth(storageKey: string, width: number | null) {
  try {
    if (width === null) window.localStorage.removeItem(storageKey);
    else window.localStorage.setItem(storageKey, String(Math.round(width)));
  } catch {
    // localStorage can be unavailable in private or sandboxed contexts.
  }
}

export type ProjectNodePanelMode = "inline" | "drawer" | "sheet";

function lifecycleVariant(lifecycle: string) {
  return lifecycle === "merged" ? "success" : lifecycle === "closed" ? "secondary" : "info";
}

function prTitle(id: string): string {
  const { repo, number } = repoGroupFromPrId(id);
  return `${repo} ${number}`.trim() || id;
}

function isChatNodeRef(node: ProjectNodeRef | null): node is { kind: "session" | "room"; id: string } {
  return node !== null && (node.kind === "session" || node.kind === "room");
}

function EmbeddedWorkHeader(props: {
  node: { kind: "session" | "room"; id: string };
  sessionNode: ProjectSessionNode | null;
  roomNode: ProjectRoomNode | null;
  title: string;
  chatActions: (() => JSX.Element) | null;
  onOpenFull: () => void;
  onDetach?: () => void;
  onClose: () => void;
}) {
  const archived = () =>
    props.node.kind === "session"
      ? props.sessionNode?.archived_at != null
      : props.roomNode?.archived_at != null;

  return (
    <div
      data-project-chat-header=""
      class="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3 py-2"
    >
      <div class="flex min-w-0 flex-1 items-center gap-2">
        <Show
          when={props.node.kind === "session" && props.sessionNode}
          fallback={<PhosphorIcon name="robot" class="h-4 w-4 shrink-0 text-status-running" />}
        >
          {(s) => <AgentIcon agent={s().agent} class="h-4 w-4 shrink-0" />}
        </Show>
        <div class="min-w-0 flex-1">
          <div class="truncate text-sm font-semibold text-foreground" title={props.title}>
            {props.title}
          </div>
          <div class="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
            <Show when={props.node.kind === "session" && props.sessionNode}>
              {(s) => (
                <>
                  <Badge variant={archived() ? "secondary" : sessionStatusVariant(s().status)} class="px-1.5 py-0 text-[10px]">
                    {archived() ? "archived" : s().status}
                  </Badge>
                  <Show when={s().worktree_branch}>
                    {(branch) => (
                      <span class="inline-flex min-w-0 items-center gap-0.5 truncate font-mono text-[10px] text-action" title={branch()}>
                        <PhosphorIcon name="git-branch" class="h-3 w-3 shrink-0" />
                        <span class="truncate">{branch()}</span>
                      </span>
                    )}
                  </Show>
                </>
              )}
            </Show>
            <Show when={props.node.kind === "room" && props.roomNode}>
              {(r) => (
                <>
                  <Badge variant={archived() ? "secondary" : "info"} class="px-1.5 py-0 text-[10px]">
                    {archived() ? "archived" : "Room"}
                  </Badge>
                  <span class="truncate">
                    {r().member_count} bot{r().member_count === 1 ? "" : "s"}
                  </span>
                </>
              )}
            </Show>
          </div>
        </div>
      </div>

      <div class="flex shrink-0 items-center gap-1">
        <Show when={props.chatActions} keyed>{(render) => render()}</Show>
        <Show when={!archived()}>
          <button
            type="button"
            data-project-panel-open-full=""
            onClick={() => props.onOpenFull()}
            title={props.node.kind === "room" ? "Open room in Sessions" : "Open chat in Sessions"}
            aria-label={props.node.kind === "room" ? "Open room in Sessions" : "Open chat in Sessions"}
            class="inline-flex h-8 w-8 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground active:bg-accent"
          >
            <PhosphorIcon name="arrow-square-out" class="h-4 w-4" />
          </button>
        </Show>
        <Show when={props.onDetach}>
          {(detach) => (
            <button
              type="button"
              data-project-panel-detach=""
              onClick={() => detach()()}
              title="Detach from project"
              aria-label="Detach from project"
              class="inline-flex h-8 w-8 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground active:bg-accent"
            >
              <PhosphorIcon name="link-break" class="h-4 w-4" />
            </button>
          )}
        </Show>
        <button
          type="button"
          onClick={() => props.onClose()}
          class="flex h-8 w-8 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-full bg-secondary text-muted-foreground hover:bg-accent active:bg-accent"
          aria-label="Close"
        >
          <PhosphorIcon name="x" class="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

function EmbeddedWorkChat(props: {
  node: { kind: "session" | "room"; id: string };
  sessionNode: ProjectSessionNode | null;
  roomNode: ProjectRoomNode | null;
  onClose: () => void;
  onHeaderActions: (render: () => JSX.Element) => () => void;
  onOpenFull: () => void;
  onDetach?: () => void;
  onSwipeBackChange?: (enabled: boolean) => void;
}) {
  const daemon = useDaemon();
  const { slots } = useFeatures();

  // If the open session/room gets archived while mounted here, reload its archived detail
  // after `session_removed` / `room_removed` clears the active list entry.
  createEffect(
    () =>
      props.node.kind === "session" && props.sessionNode?.archived_at != null
        ? props.node.id
        : null,
    (id) => {
      if (id) void daemon.loadSession(id);
    },
  );
  createEffect(
    () =>
      props.node.kind === "room" && props.roomNode?.archived_at != null
        ? props.node.id
        : null,
    (id) => {
      if (id) void daemon.loadRoom(id);
    },
  );

  const sessionId = () => (props.node.kind === "session" ? props.node.id : null);
  const roomId = () => (props.node.kind === "room" ? props.node.id : null);

  return (
    <div
      data-project-embedded-chat={`${props.node.kind}:${props.node.id}`}
      class="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <Switch>
        <Match when={sessionId()} keyed>
          {(id: string) => (
            <SessionChat
              sessionId={id}
              embedded
              onBack={props.onClose}
              onSegmentChange={(seg) => props.onSwipeBackChange?.(seg === "chat")}
              onHeaderActions={props.onHeaderActions}
              onDetachFromProject={props.onDetach}
              onOpenInSessions={props.onOpenFull}
            />
          )}
        </Match>
        <Match when={roomId()} keyed>
          {(id: string) =>
            slots.rooms ? (
              slots.rooms.renderDetail({
                roomId: id,
                onBack: props.onClose,
                setSwipeBack: (enabled) => props.onSwipeBackChange?.(enabled),
                embedded: true,
                onHeaderActions: props.onHeaderActions,
                onDetachFromProject: props.onDetach,
                onOpenInSessions: props.onOpenFull,
              })
            ) : (
              <div class="flex flex-1 items-center justify-center p-6 text-center text-xs text-muted-foreground">
                Rooms are not available in this app yet.
              </div>
            )
          }
        </Match>
      </Switch>
    </div>
  );
}

export function ProjectNodePanel(props: {
  mode: ProjectNodePanelMode;
  hostWidth: () => number;
  node: ProjectNodeRef | null;
  detail: ProjectDetail;
  onClose: () => void;
  onSelect: (node: ProjectNodeRef) => void;
  onRequestDetach: (target: { kind: "session" | "room"; id: string; label: string }) => void;
  onChanged: () => void;
}) {
  const nav = useNavigation();
  const [savedNodeWidth, setSavedNodeWidth] = createSignal<number | null>(readSavedWidth(NODE_PANEL_SPEC.storageKey));
  const [savedChatWidth, setSavedChatWidth] = createSignal<number | null>(readSavedWidth(CHAT_PANEL_SPEC.storageKey));
  const [dragWidth, setDragWidth] = createSignal<number | null>(null);
  const [resizing, setResizing] = createSignal(false);
  const [asideEl, setAsideEl] = createSignal<HTMLElement | null>(null);
  const [scrollEl, setScrollEl] = createSignal<HTMLDivElement | null>(null);
  const [chatHeaderActions, setChatHeaderActions] = createSignal<{ id: number; render: () => JSX.Element } | null>(null);
  const [swipeBack, setSwipeBack] = createSignal(true);
  const [exitDoneTick, setExitDoneTick] = createSignal(0);
  let nextChatActionsId = 0;
  let stopDrag: (() => void) | null = null;
  let exitTimer: number | null = null;
  let lastExitTick = 0;

  const clearExitTimer = () => {
    if (exitTimer !== null) {
      window.clearTimeout(exitTimer);
      exitTimer = null;
    }
  };

  const registerChatHeaderActions = (render: () => JSX.Element) => {
    const id = ++nextChatActionsId;
    setChatHeaderActions({ id, render });
    return () => {
      setChatHeaderActions((cur) => (cur?.id === id ? null : cur));
    };
  };

  onCleanup(() => {
    stopDrag?.();
    clearExitTimer();
  });

  const open = () => props.node !== null;

  // Keep the last selected node mounted through the closing slide, then unmount it.
  const displayNode = createMemo<ProjectNodeRef | null>((prev) => {
    const tick = exitDoneTick();
    const next = props.node;
    if (next) {
      clearExitTimer();
      lastExitTick = tick;
      return next;
    }
    if (tick !== lastExitTick) {
      lastExitTick = tick;
      return null;
    }
    if (prev) {
      if (exitTimer === null) {
        exitTimer = window.setTimeout(() => {
          exitTimer = null;
          setExitDoneTick((n) => n + 1);
        }, PANEL_EXIT_MS);
      }
      return prev;
    }
    return null;
  });
  const shownNode = () => (props.mode === "inline" ? displayNode() : props.node);

  const isChat = () => isChatNodeRef(shownNode());
  const spec = () => (isChat() ? CHAT_PANEL_SPEC : NODE_PANEL_SPEC);

  const savedWidth = () => (isChat() ? savedChatWidth() : savedNodeWidth());
  const saveWidth = (next: number | null) => {
    const s = spec();
    if (isChat()) setSavedChatWidth(next);
    else setSavedNodeWidth(next);
    writeSavedWidth(s.storageKey, next);
  };

  const maxWidth = (containerW = props.hostWidth(), s = spec()) => {
    if (!(containerW > 0)) return s.fallbackMaxWidth;
    return Math.max(
      s.minWidth,
      Math.min(s.maxWidth, containerW - s.minLeft, Math.floor(containerW * s.maxRatio)),
    );
  };

  const clampWidth = (raw: number, containerW = props.hostWidth(), s = spec()) => {
    const upper = maxWidth(containerW, s);
    return Math.round(Math.max(s.minWidth, Math.min(raw, upper)));
  };

  const defaultWidth = (containerW = props.hostWidth(), s = spec()) =>
    clampWidth(Math.round(Math.max(s.defaultMin, Math.min(s.defaultMax, containerW * s.defaultRatio))), containerW, s);

  const resolvedWidth = () => {
    const raw = dragWidth() ?? savedWidth();
    return raw === null ? defaultWidth() : clampWidth(raw);
  };

  const liveHostWidth = () => {
    const measured = props.hostWidth();
    if (measured > 0) return measured;
    const parentW = asideEl()?.parentElement?.getBoundingClientRect().width ?? 0;
    return parentW > 0 ? parentW : 0;
  };

  const onResizePointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    stopDrag?.();

    const activeSpec = spec();
    const hostWidth = liveHostWidth();
    const startWidth = resolvedWidth();
    const startX = e.clientX;
    let current = clampWidth(startWidth, hostWidth, activeSpec);
    let moved = false;

    const handleEl = e.currentTarget as HTMLElement | null;
    try {
      handleEl?.setPointerCapture?.(e.pointerId);
    } catch {
      // Synthetic pointer events in tests may not carry an active pointer id.
    }

    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    setResizing(true);
    setDragWidth(current);

    const onMove = (ev: PointerEvent) => {
      const liveHost = liveHostWidth() > 0 ? liveHostWidth() : hostWidth;
      // The handle sits on the left edge of a right-hand panel, so dragging left widens it.
      const next = clampWidth(startWidth - (ev.clientX - startX), liveHost, activeSpec);
      if (next !== current) {
        current = next;
        moved = true;
        setDragWidth(next);
      } else if (ev.clientX !== startX) {
        moved = true;
      }
    };

    const finish = (commit: boolean) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      try {
        if (handleEl?.hasPointerCapture?.(e.pointerId)) handleEl.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore if capture was already released.
      }
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      stopDrag = null;
      if (commit && moved) saveWidth(current);
      setDragWidth(null);
      setResizing(false);
    };

    const onUp = () => finish(true);
    const onCancel = () => finish(false);

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    stopDrag = () => finish(false);
  };

  const onResizeDblClick = () => saveWidth(null);

  const onResizeKeyDown = (e: KeyboardEvent) => {
    const s = spec();
    const cur = resolvedWidth();
    const step = e.shiftKey ? 32 : 16;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      saveWidth(clampWidth(cur + step));
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      saveWidth(clampWidth(cur - step));
    } else if (e.key === "Home") {
      e.preventDefault();
      saveWidth(s.minWidth);
    } else if (e.key === "End") {
      e.preventDefault();
      saveWidth(maxWidth());
    } else if (e.key === "0" || e.key === "Backspace") {
      e.preventDefault();
      saveWidth(null);
    }
  };

  const sessionNode = createMemo<ProjectSessionNode | null>(() => {
    const node = shownNode();
    if (!node || node.kind !== "session") return null;
    return props.detail.sessions.find((s) => s.session_id === node.id) ?? null;
  });

  const roomNode = createMemo<ProjectRoomNode | null>(() => {
    const node = shownNode();
    if (!node || node.kind !== "room") return null;
    return props.detail.rooms.find((r) => r.room_id === node.id) ?? null;
  });

  const title = createMemo(() => {
    const node = shownNode();
    if (!node) return "";
    switch (node.kind) {
      case "project":
        return props.detail.project.title;
      case "session": {
        const session = sessionNode();
        return session ? projectSessionTitle(session) : node.id;
      }
      case "room": {
        const room = roomNode();
        return room ? projectRoomTitle(room) : node.id;
      }
      case "pr":
        return props.detail.prs.find((p) => p.pr.id === node.id)?.pr.title || node.id;
      case "repo":
        return props.detail.repos.find((r) => r.repo_key === node.id)?.label || node.id;
    }
  });

  const description = () => {
    const node = shownNode();
    if (!node) return undefined;
    if (node.kind === "session") return "Session";
    if (node.kind === "room") return "Room";
    if (node.kind === "pr") return "Pull request node";
    if (node.kind === "repo") return "Repository node";
    return "Project root";
  };

  const detachHandler = createMemo<(() => void) | undefined>(() => {
    const node = shownNode();
    if (!node) return undefined;
    if (node.kind === "session") {
      const s = sessionNode();
      if (!s || s.project_origin !== "attached") return undefined;
      return () => props.onRequestDetach({ kind: "session", id: s.session_id, label: projectSessionTitle(s) });
    }
    if (node.kind === "room") {
      const r = roomNode();
      if (!r || r.project_origin !== "attached") return undefined;
      return () => props.onRequestDetach({ kind: "room", id: r.room_id, label: projectRoomTitle(r) });
    }
    return undefined;
  });

  const openFullHandler = () => {
    const node = shownNode();
    if (!isChatNodeRef(node)) return;
    props.onClose();
    nav.select({ kind: node.kind, id: node.id });
  };

  // Reset transient state when switching nodes.
  createEffect(
    () => {
      const node = shownNode();
      return {
        key: node ? projectNodeKey(node.kind, node.id) : null,
        el: scrollEl(),
      };
    },
    ({ key, el }) => {
      setSwipeBack(true);
      if (!key) setChatHeaderActions(null);
      if (key && el) el.scrollTop = 0;
    },
  );

  // Escape closes the narrow desktop overlay drawer for embedded chats (unless inside a dialog/input).
  createEffect(
    () => props.mode === "drawer" && isChat(),
    (active) => {
      if (!active) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key !== "Escape") return;
        if (document.querySelector('[role="dialog"], [role="listbox"], [role="menu"]')) return;
        const target = e.target as HTMLElement | null;
        if (target?.isContentEditable || target?.closest("input, textarea, select, [contenteditable]")) return;
        e.preventDefault();
        props.onClose();
      };
      window.addEventListener("keydown", onKey);
      return () => window.removeEventListener("keydown", onKey);
    },
  );

  const nodeDetailsContent = () => (
    <Show when={shownNode() && !isChat() ? shownNode() : null} fallback={null}>
      {(node) => (
        <NodeDetails
          node={node()}
          detail={props.detail}
          onClose={props.onClose}
          onSelect={props.onSelect}
          onChanged={props.onChanged}
        />
      )}
    </Show>
  );

  const chatNode = () => {
    const node = shownNode();
    return isChatNodeRef(node) ? node : null;
  };

  return (
    <Show
      when={props.mode === "inline"}
      fallback={
        <Show
          when={props.mode === "drawer"}
          fallback={
            <>
              <BottomSheet
                open={props.node !== null && !isChat()}
                onOpenChange={(open) => !open && props.onClose()}
                title={title()}
                description={description()}
                tall
              >
                {nodeDetailsContent()}
              </BottomSheet>
              <Show when={chatNode()}>
                {(node) => (
                  <div
                    data-project-chat-cover={`${node().kind}:${node().id}`}
                    style={{
                      top: "var(--app-offset-top, 0px)",
                      height: "var(--app-height, 100dvh)",
                    }}
                    class="fixed inset-x-0 z-30 flex flex-col bg-background"
                  >
                    <SwipeBackView enabled={swipeBack()} onBack={props.onClose}>
                      <EmbeddedWorkChat
                        node={node()}
                        sessionNode={sessionNode()}
                        roomNode={roomNode()}
                        onClose={props.onClose}
                        onHeaderActions={registerChatHeaderActions}
                        onOpenFull={openFullHandler}
                        onDetach={detachHandler()}
                        onSwipeBackChange={setSwipeBack}
                      />
                    </SwipeBackView>
                  </div>
                )}
              </Show>
            </>
          }
        >
          <>
            <SideDrawer
              open={props.node !== null && !isChat()}
              onOpenChange={(open) => !open && props.onClose()}
              title={title()}
              description={description()}
            >
              {nodeDetailsContent()}
            </SideDrawer>
            <Show when={chatNode()}>
              {(node) => (
                <>
                  <div
                    data-project-chat-drawer-backdrop=""
                    onClick={() => props.onClose()}
                    class="fixed inset-0 z-30 animate-backdrop-fade-in bg-black/45 backdrop-blur-xs dark:bg-black/75"
                  />
                  <aside
                    data-project-node-panel=""
                    data-project-panel-kind="chat"
                    data-project-chat-drawer={`${node().kind}:${node().id}`}
                    style={{
                      top: "var(--app-offset-top, 0px)",
                      height: "var(--app-height, 100dvh)",
                    }}
                    class="fixed right-0 z-30 flex w-[min(92vw,560px)] animate-drawer-in-right flex-col border-l border-border bg-card shadow-2xl safe-top safe-bottom safe-right"
                  >
                    <EmbeddedWorkHeader
                      node={node()}
                      sessionNode={sessionNode()}
                      roomNode={roomNode()}
                      title={title()}
                      chatActions={chatHeaderActions()?.render ?? null}
                      onOpenFull={openFullHandler}
                      onDetach={detachHandler()}
                      onClose={props.onClose}
                    />
                    <EmbeddedWorkChat
                      node={node()}
                      sessionNode={sessionNode()}
                      roomNode={roomNode()}
                      onClose={props.onClose}
                      onHeaderActions={registerChatHeaderActions}
                      onOpenFull={openFullHandler}
                      onDetach={detachHandler()}
                    />
                  </aside>
                </>
              )}
            </Show>
          </>
        </Show>
      }
    >
      <aside
        ref={setAsideEl}
        data-project-node-panel=""
        data-project-panel-kind={isChat() ? "chat" : "node"}
        data-open={open() ? "true" : "false"}
        data-resizing={resizing() ? "true" : undefined}
        aria-hidden={!open() ? "true" : undefined}
        inert={!open() ? true : undefined}
        style={{ width: open() ? `${resolvedWidth()}px` : "0px" }}
        class={[
          "relative flex h-full min-h-0 shrink-0 flex-col",
          open() ? "border-l border-border bg-card" : "pointer-events-none border-l-0",
          resizing() ? "" : `transition-[width] ${PANEL_EASE}`,
        ].join(" ")}
      >
        <Show when={open()}>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={isChat() ? "Resize session panel" : "Resize node details panel"}
            aria-valuemin={spec().minWidth}
            aria-valuemax={maxWidth()}
            aria-valuenow={Math.round(resolvedWidth())}
            tabindex={0}
            data-project-node-resize=""
            onPointerDown={onResizePointerDown}
            onDblClick={onResizeDblClick}
            onKeyDown={onResizeKeyDown}
            class="group/resize absolute inset-y-0 left-0 z-10 w-2.5 -translate-x-1/2 cursor-col-resize touch-none select-none focus-visible:outline-none"
          >
            <span
              aria-hidden="true"
              class={[
                "mx-auto block h-full w-0.5 transition-colors duration-150",
                resizing()
                  ? "bg-ring"
                  : "bg-transparent group-hover/resize:bg-ring/60 group-focus-visible/resize:bg-ring/70",
              ].join(" ")}
            />
          </div>
        </Show>

        <div class="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden">
          <div
            data-project-node-slide=""
            style={{ width: `${resolvedWidth()}px` }}
            class={[
              "flex h-full min-h-0 shrink-0 flex-col transition-[opacity,transform]",
              PANEL_EASE,
              open() ? "translate-x-0 opacity-100" : "pointer-events-none translate-x-3 opacity-0",
            ].join(" ")}
          >
            <Show when={shownNode()}>
              <Show
                when={chatNode()}
                fallback={
                  <>
                    <div class="flex shrink-0 items-start justify-between gap-3 border-b border-border/70 px-4 py-3">
                      <div class="min-w-0">
                        <div class="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                          {description()}
                        </div>
                        <div class="truncate text-base font-semibold text-foreground" title={title()}>
                          {title()}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={props.onClose}
                        class="flex h-8 w-8 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-full bg-secondary text-muted-foreground hover:bg-accent active:bg-accent"
                        aria-label="Close"
                      >
                        <PhosphorIcon name="x" class="h-4 w-4" />
                      </button>
                    </div>
                    <div ref={setScrollEl} data-project-node-scroll="" class="scroll-touch min-h-0 flex-1 overflow-y-auto px-4 py-3">
                      {nodeDetailsContent()}
                    </div>
                  </>
                }
              >
                {(chat) => (
                  <>
                    <EmbeddedWorkHeader
                      node={chat()}
                      sessionNode={sessionNode()}
                      roomNode={roomNode()}
                      title={title()}
                      chatActions={chatHeaderActions()?.render ?? null}
                      onOpenFull={openFullHandler}
                      onDetach={detachHandler()}
                      onClose={props.onClose}
                    />
                    <EmbeddedWorkChat
                      node={chat()}
                      sessionNode={sessionNode()}
                      roomNode={roomNode()}
                      onClose={props.onClose}
                      onHeaderActions={registerChatHeaderActions}
                      onOpenFull={openFullHandler}
                      onDetach={detachHandler()}
                    />
                  </>
                )}
              </Show>
            </Show>
          </div>
        </div>
      </aside>
    </Show>
  );
}

function NodeDetails(props: {
  node: ProjectNodeRef;
  detail: ProjectDetail;
  onClose: () => void;
  onSelect: (node: ProjectNodeRef) => void;
  onChanged: () => void;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [busy, setBusy] = createSignal(false);

  async function run(run: () => Promise<unknown>) {
    if (busy()) return;
    setBusy(true);
    try {
      await run();
      void daemon.refreshPrs();
      void daemon.refreshProjects();
      props.onChanged();
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const linkButton = (onClick: () => void, children: any) => (
    <button
      type="button"
      onClick={onClick}
      class="flex w-full min-w-0 cursor-pointer touch-manipulation items-center justify-between gap-2 rounded-lg border border-border bg-background px-2.5 py-2 text-left text-xs hover:bg-accent active:bg-accent"
    >
      {children}
    </button>
  );

  return (
    <div data-project-node-detail={`${props.node.kind}:${props.node.id}`} class="space-y-4 pb-3">
      <Show when={props.node.kind === "project"}>
        <div class="space-y-2 text-xs">
          <div class="text-muted-foreground">Root of this project.</div>
          <div class="flex flex-wrap gap-1.5">
            <Badge variant={props.detail.project.status === "open" ? "info" : props.detail.project.status === "completed" ? "success" : "secondary"}>
              {props.detail.project.status}
            </Badge>
            <Badge variant="secondary">{props.detail.project.session_count} sessions</Badge>
            <Badge variant="secondary">{props.detail.project.repo_count} repos</Badge>
          </div>
          <Show when={props.detail.project.description}>
            <p class="whitespace-pre-wrap break-words text-muted-foreground">{props.detail.project.description}</p>
          </Show>
          <div class="font-mono text-[10px] text-muted-foreground">
            Created {formatRelativeTime(props.detail.project.created_at)} · updated {formatRelativeTime(props.detail.project.updated_at)}
          </div>
        </div>
      </Show>

      <Show when={props.node.kind === "pr" ? props.detail.prs.find((p) => p.pr.id === props.node.id) : null}>
        {(item) => {
          const pr = () => item().pr;
          const lifecycle = () => prLifecycleOf(pr());
          const paused = () => isPrWatchPaused(pr());
          const linkedSessions = () =>
            item().session_ids.map((sid) => props.detail.sessions.find((s) => s.session_id === sid)).filter(Boolean);
          return (
            <div class="space-y-4">
              <div class="flex flex-wrap items-center gap-1.5">
                <Badge variant={lifecycleVariant(lifecycle())}>{lifecycle()}</Badge>
                <Show when={paused() && lifecycle() === "open"}>
                  <Badge variant="warning">Paused</Badge>
                </Show>
                <Show when={pr().human_open > 0}>
                  <Badge variant="warning">{pr().human_open} human comment{pr().human_open === 1 ? "" : "s"}</Badge>
                </Show>
              </div>
              <div class="space-y-2 rounded-xl border border-border bg-background p-3 text-xs">
                <div class="break-words font-semibold text-foreground">{pr().title || pr().id}</div>
                <div class="break-all font-mono text-[10px] text-muted-foreground">{pr().id}</div>
                <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                  <span>Status: {pr().last_status}</span>
                  <Show when={pr().last_checked_at}>
                    <span>checked {formatRelativeTime(pr().last_checked_at)}</span>
                  </Show>
                </div>
                <Show when={paused() && lifecycle() === "open"}>
                  <div class="rounded-lg border border-status-waiting/35 bg-status-waiting/10 px-2.5 py-2 text-[11px] text-status-waiting">
                    Last known status · {pr().last_status}
                  </div>
                </Show>
                <Show when={lifecycle() !== "open"}>
                  <div class="rounded-lg border border-border bg-card px-2.5 py-2 text-[11px] text-muted-foreground">
                    This PR is {lifecycle()} and cannot be resumed.
                  </div>
                </Show>
              </div>
              <Show when={item().session_ids.length > 0}>
                <div class="space-y-1.5">
                  <div class="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Linked sessions</div>
                  <For each={item().session_ids} keyed={(sid) => sid}>
                    {(sid) =>
                      linkButton(
                        () => props.onSelect({ kind: "session", id: sid() }),
                        <>
                          <span class="min-w-0 truncate font-medium text-foreground">
                            {linkedSessions().find((s) => s?.session_id === sid())?.title || sid()}
                          </span>
                          <PhosphorIcon name="arrow-right" class="h-3 w-3 text-muted-foreground" />
                        </>,
                      )
                    }
                  </For>
                </div>
              </Show>
              <div class="flex flex-col gap-2">
                <ExternalLink
                  href={pr().url}
                  class="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-md border border-border bg-secondary px-3 text-sm font-medium text-action hover:bg-accent"
                >
                  Open on GitHub <PhosphorIcon name="arrow-square-out" class="h-3.5 w-3.5" />
                </ExternalLink>
                <UiButton size="lg" variant="secondary" class="w-full" disabled={busy()} onClick={() => void run(() => daemon.api.checkPrs(pr().id))}>
                  {busy() ? (
                    <>
                      <LeashLoader class="h-4 w-4" /> Checking…
                    </>
                  ) : (
                    <>
                      <PhosphorIcon name="arrows-clockwise" class="h-3.5 w-3.5" /> Check now
                    </>
                  )}
                </UiButton>
                <Show when={lifecycle() === "open" && paused()}>
                  <UiButton size="lg" class="w-full" disabled={busy()} onClick={() => void run(() => daemon.api.resumePr({ pr_id: pr().id }))}>
                    Resume watching
                  </UiButton>
                </Show>
                <Show when={lifecycle() === "open" && !paused()}>
                  <UiButton
                    size="lg"
                    variant="outline"
                    class="w-full"
                    disabled={busy()}
                    onClick={() => void run(() => daemon.api.unwatchPr(pr().id))}
                  >
                    Pause watching
                  </UiButton>
                </Show>
              </div>
            </div>
          );
        }}
      </Show>

      <Show when={props.node.kind === "repo" ? props.detail.repos.find((r) => r.repo_key === props.node.id) : null}>
        {(repo) => {
          const sessions = () =>
            props.detail.sessions.filter(
              (s) => s.repo_keys.includes(repo().repo_key) || repo().session_ids.includes(s.session_id),
            );
          const rooms = () =>
            props.detail.rooms.filter((r) => r.repo_keys.includes(repo().repo_key) || repo().room_ids.includes(r.room_id));
          const prs = () => prsForRepo(props.detail.prs, repo().repo_key);
          return (
            <div class="space-y-4">
              <div class="space-y-1.5 rounded-xl border border-border bg-background p-3 text-xs">
                <div class="text-[10px] uppercase tracking-wide text-muted-foreground">Canonical repo key</div>
                <div class="break-all font-mono text-[11px] text-foreground">{repo().repo_key}</div>
                <Show when={repo().local_paths.length > 0}>
                  <div class="border-t border-border/70 pt-2">
                    <div class="text-[10px] uppercase tracking-wide text-muted-foreground">Local paths</div>
                    <For each={repo().local_paths}>
                      {(path) => <div class="break-all font-mono text-[11px] text-foreground/90">{path}</div>}
                    </For>
                  </div>
                </Show>
              </div>
              <Show when={sessions().length > 0}>
                <div class="space-y-1.5">
                  <div class="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Sessions</div>
                  <For each={sessions()} keyed={(s) => s.session_id}>
                    {(session) =>
                      linkButton(
                        () => props.onSelect({ kind: "session", id: session().session_id }),
                        <span class="min-w-0 truncate font-medium text-foreground">{projectSessionTitle(session())}</span>,
                      )
                    }
                  </For>
                </div>
              </Show>
              <Show when={rooms().length > 0}>
                <div class="space-y-1.5">
                  <div class="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Rooms</div>
                  <For each={rooms()} keyed={(r) => r.room_id}>
                    {(room) =>
                      linkButton(
                        () => props.onSelect({ kind: "room", id: room().room_id }),
                        <span class="min-w-0 truncate font-medium text-foreground">{projectRoomTitle(room())}</span>,
                      )
                    }
                  </For>
                </div>
              </Show>
              <Show when={prs().length > 0}>
                <div class="space-y-1.5">
                  <div class="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Pull requests</div>
                  <For each={prs()} keyed={(p) => p.pr.id}>
                    {(item) =>
                      linkButton(
                        () => props.onSelect({ kind: "pr", id: item().pr.id }),
                        <span class="min-w-0 truncate font-medium text-foreground">{item().pr.title || prTitle(item().pr.id)}</span>,
                      )
                    }
                  </For>
                </div>
              </Show>
            </div>
          );
        }}
      </Show>
    </div>
  );
}
