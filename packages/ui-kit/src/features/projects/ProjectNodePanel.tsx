import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { useNavigation } from "../../app/navigation";
import { useToasts } from "../../app/toasts";
import { AgentIcon } from "../../components/AgentIcon";
import { BottomSheet } from "../../components/BottomSheet";
import { ExternalLink } from "../../components/links";
import { LeashLoader } from "../../components/LeashLoader";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, UiButton } from "../../components/primitives";
import { SideDrawer } from "../../components/SideDrawer";
import { useDaemon } from "../../daemon/context";
import type { ProjectDetail } from "../../daemon/generated/protocol";
import { errorMessage, formatRelativeTime, folderName, repoGroupFromPrId, sessionStatusVariant } from "../../lib/format";
import { isPrWatchPaused, prLifecycleOf } from "../prs/grouping";
import {
  prsForRepo,
  prsForRoom,
  prsForSession,
  projectNodeKey,
  projectRoomTitle,
  projectSessionTitle,
  reposForRoom,
  reposForSession,
  type ProjectNodeRef,
} from "./grouping";

const PANEL_MIN_WIDTH = 280;
const PANEL_MIN_LEFT = 320;
const PANEL_MAX_WIDTH = 640;
const PANEL_MAX_RATIO = 0.55;
const PANEL_FALLBACK_MAX_WIDTH = 480;
const PANEL_WIDTH_STORAGE_KEY = "leash_project_node_panel_width";

function readSavedPanelWidth(): number | null {
  try {
    const raw = window.localStorage.getItem(PANEL_WIDTH_STORAGE_KEY);
    if (raw === null) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function writeSavedPanelWidth(width: number | null) {
  try {
    if (width === null) window.localStorage.removeItem(PANEL_WIDTH_STORAGE_KEY);
    else window.localStorage.setItem(PANEL_WIDTH_STORAGE_KEY, String(Math.round(width)));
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
  const [savedWidth, setSavedWidth] = createSignal<number | null>(readSavedPanelWidth());
  const [dragWidth, setDragWidth] = createSignal<number | null>(null);
  const [resizing, setResizing] = createSignal(false);
  const [asideEl, setAsideEl] = createSignal<HTMLElement | null>(null);
  const [scrollEl, setScrollEl] = createSignal<HTMLDivElement | null>(null);
  let stopDrag: (() => void) | null = null;

  onCleanup(() => stopDrag?.());

  const maxWidth = (containerW = props.hostWidth()) => {
    if (!(containerW > 0)) return PANEL_FALLBACK_MAX_WIDTH;
    return Math.max(
      PANEL_MIN_WIDTH,
      Math.min(PANEL_MAX_WIDTH, containerW - PANEL_MIN_LEFT, Math.floor(containerW * PANEL_MAX_RATIO)),
    );
  };

  const clampWidth = (raw: number, containerW = props.hostWidth()) => {
    const upper = maxWidth(containerW);
    return Math.round(Math.max(PANEL_MIN_WIDTH, Math.min(raw, upper)));
  };

  const defaultWidth = (containerW = props.hostWidth()) =>
    clampWidth(Math.round(Math.max(300, Math.min(420, containerW * 0.38))), containerW);

  const resolvedWidth = () => {
    const raw = dragWidth() ?? savedWidth();
    return raw === null ? defaultWidth() : clampWidth(raw);
  };

  const saveWidth = (next: number | null) => {
    setSavedWidth(next);
    writeSavedPanelWidth(next);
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

    const hostWidth = liveHostWidth();
    const startWidth = asideEl()?.getBoundingClientRect().width ?? resolvedWidth();
    const startX = e.clientX;
    let current = clampWidth(startWidth, hostWidth);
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
      const next = clampWidth(startWidth - (ev.clientX - startX), liveHost);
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
      saveWidth(PANEL_MIN_WIDTH);
    } else if (e.key === "End") {
      e.preventDefault();
      saveWidth(maxWidth());
    } else if (e.key === "0" || e.key === "Backspace") {
      e.preventDefault();
      saveWidth(null);
    }
  };

  const title = createMemo(() => {
    const node = props.node;
    if (!node) return "";
    switch (node.kind) {
      case "project":
        return props.detail.project.title;
      case "session": {
        const session = props.detail.sessions.find((s) => s.session_id === node.id);
        return session ? projectSessionTitle(session) : node.id;
      }
      case "room": {
        const room = props.detail.rooms.find((r) => r.room_id === node.id);
        return room ? projectRoomTitle(room) : node.id;
      }
      case "pr":
        return props.detail.prs.find((p) => p.pr.id === node.id)?.pr.title || node.id;
      case "repo":
        return props.detail.repos.find((r) => r.repo_key === node.id)?.label || node.id;
    }
  });
  const description = () => {
    const node = props.node;
    if (!node) return undefined;
    if (node.kind === "session") return "Session node";
    if (node.kind === "room") return "Room node";
    if (node.kind === "pr") return "Pull request node";
    if (node.kind === "repo") return "Repository node";
    return "Project root";
  };
  const content = () => (
    <Show when={props.node} fallback={null}>
      {(node) => (
        <NodeDetails
          node={node()}
          detail={props.detail}
          onClose={props.onClose}
          onSelect={props.onSelect}
          onRequestDetach={props.onRequestDetach}
          onChanged={props.onChanged}
        />
      )}
    </Show>
  );
  // Switching nodes in place keeps the column width but starts the new details at the top.
  createEffect(
    () => {
      const node = props.node;
      return {
        key: node ? projectNodeKey(node.kind, node.id) : null,
        el: scrollEl(),
      };
    },
    ({ key, el }) => {
      if (key && el) el.scrollTop = 0;
    },
  );

  return (
    <Show
      when={props.mode === "inline"}
      fallback={
        <Show
          when={props.mode === "drawer"}
          fallback={
            <BottomSheet
              open={props.node !== null}
              onOpenChange={(open) => !open && props.onClose()}
              title={title()}
              description={description()}
              tall
            >
              {content()}
            </BottomSheet>
          }
        >
          <SideDrawer
            open={props.node !== null}
            onOpenChange={(open) => !open && props.onClose()}
            title={title()}
            description={description()}
          >
            {content()}
          </SideDrawer>
        </Show>
      }
    >
      <Show when={props.node}>
        {(node) => (
          <aside
            ref={setAsideEl}
            data-project-node-panel=""
            data-resizing={resizing() ? "true" : undefined}
            style={{ width: `${resolvedWidth()}px` }}
            class={[
              "relative flex h-full min-h-0 shrink-0 flex-col border-l border-border bg-card",
              resizing() ? "" : "transition-[width] duration-200 ease-out",
            ].join(" ")}
          >
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize node details panel"
              aria-valuemin={PANEL_MIN_WIDTH}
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
            <div class="flex shrink-0 items-start justify-between gap-3 border-b border-border/70 px-4 py-3">
              <div class="min-w-0">
                <div class="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{description()}</div>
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
              {content()}
            </div>
          </aside>
        )}
      </Show>
    </Show>
  );
}

function NodeDetails(props: {
  node: ProjectNodeRef;
  detail: ProjectDetail;
  onClose: () => void;
  onSelect: (node: ProjectNodeRef) => void;
  onRequestDetach: (target: { kind: "session" | "room"; id: string; label: string }) => void;
  onChanged: () => void;
}) {
  const daemon = useDaemon();
  const nav = useNavigation();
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

      <Show when={props.node.kind === "session" ? props.detail.sessions.find((s) => s.session_id === props.node.id) : null}>
        {(session) => {
          const archived = () => session().archived_at != null;
          const prs = () => prsForSession(props.detail, session().session_id);
          const repos = () => reposForSession(props.detail, session());
          return (
            <div class="space-y-4">
              <div class="break-words text-sm font-semibold text-foreground">{projectSessionTitle(session())}</div>
              <div class="flex flex-wrap items-center gap-1.5">
                <Badge variant={sessionStatusVariant(session().status)}>{session().status}</Badge>
                <span class="inline-flex items-center gap-1 text-xs text-muted-foreground">
                  <AgentIcon agent={session().agent} class="h-3.5 w-3.5" /> {session().agent}
                </span>
                <Badge variant={session().project_origin === "created" ? "default" : "secondary"}>
                  {session().project_origin === "created" ? "created" : "attached"}
                </Badge>
                <Show when={archived()}>
                  <Badge variant="secondary">archived</Badge>
                </Show>
              </div>
              <Show when={archived()}>
                <div class="rounded-lg border border-border bg-background px-2.5 py-2 text-[11px] text-muted-foreground">
                  This session is archived and read-only. Its history and links stay here for reference.
                </div>
              </Show>
              <div class="space-y-2 rounded-xl border border-border bg-background p-3 text-xs">
                <div>
                  <div class="text-[10px] uppercase tracking-wide text-muted-foreground">Working directory</div>
                  <div class="mt-0.5 break-all font-mono text-[11px] text-foreground">{session().cwd}</div>
                </div>
                <Show when={session().worktree_path || session().worktree_branch}>
                  <div class="border-t border-border/70 pt-2">
                    <div class="text-[10px] uppercase tracking-wide text-muted-foreground">Worktree</div>
                    <Show when={session().worktree_branch}>
                      {(branch) => (
                        <div class="mt-0.5 flex items-center gap-1 font-mono text-[11px] text-action">
                          <PhosphorIcon name="git-branch" class="h-3.5 w-3.5" /> {branch()}
                        </div>
                      )}
                    </Show>
                    <Show when={session().worktree_path}>
                      {(path) => <div class="mt-0.5 break-all font-mono text-[11px] text-foreground/90">{path()}</div>}
                    </Show>
                  </div>
                </Show>
                <div class="grid grid-cols-2 gap-2 border-t border-border/70 pt-2 text-[11px] text-muted-foreground">
                  <span>Created {formatRelativeTime(session().created_at)}</span>
                  <span class="text-right">Updated {formatRelativeTime(session().updated_at)}</span>
                </div>
              </div>
              <Show when={prs().length > 0}>
                <div class="space-y-1.5">
                  <div class="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Linked PRs</div>
                  <For each={prs()} keyed={(p) => p.pr.id}>
                    {(item) =>
                      linkButton(
                        () => props.onSelect({ kind: "pr", id: item().pr.id }),
                        <>
                          <span class="min-w-0 truncate font-medium text-foreground">{item().pr.title || prTitle(item().pr.id)}</span>
                          <Badge variant={lifecycleVariant(prLifecycleOf(item().pr))}>
                            {prLifecycleOf(item().pr)}
                          </Badge>
                        </>,
                      )
                    }
                  </For>
                </div>
              </Show>
              <Show when={repos().length > 0}>
                <div class="space-y-1.5">
                  <div class="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Linked repos</div>
                  <For each={repos()} keyed={(r) => r.repo_key}>
                    {(repo) =>
                      linkButton(
                        () => props.onSelect({ kind: "repo", id: repo().repo_key }),
                        <>
                          <span class="min-w-0 truncate font-medium text-foreground">{repo().label}</span>
                          <PhosphorIcon name="folders" class="h-3.5 w-3.5 text-muted-foreground" />
                        </>,
                      )
                    }
                  </For>
                </div>
              </Show>
              <div class="flex flex-col gap-2">
                <Show when={!archived()}>
                  <UiButton
                    size="lg"
                    class="w-full"
                    onClick={() => {
                      props.onClose();
                      nav.select({ kind: "session", id: session().session_id });
                    }}
                  >
                    Open chat
                  </UiButton>
                </Show>
                <Show when={session().project_origin === "attached"} fallback={
                  <div class="text-[11px] text-muted-foreground">
                    Created in this project — this session cannot be detached.
                  </div>
                }>
                  <UiButton
                    size="lg"
                    variant="outline"
                    class="w-full"
                    disabled={busy()}
                    onClick={() =>
                      props.onRequestDetach({
                        kind: "session",
                        id: session().session_id,
                        label: projectSessionTitle(session()),
                      })
                    }
                  >
                    Detach from project
                  </UiButton>
                </Show>
              </div>
            </div>
          );
        }}
      </Show>

      <Show when={props.node.kind === "room" ? props.detail.rooms.find((r) => r.room_id === props.node.id) : null}>
        {(room) => {
          const archived = () => room().archived_at != null;
          const prs = () => prsForRoom(props.detail, room());
          const repos = () => reposForRoom(props.detail, room());
          return (
            <div class="space-y-4">
              <div class="break-words text-sm font-semibold text-foreground">{projectRoomTitle(room())}</div>
              <div class="flex flex-wrap items-center gap-1.5">
                <Badge variant="info">Room</Badge>
                <Badge variant="secondary">{room().member_count} bot{room().member_count === 1 ? "" : "s"}</Badge>
                <Badge variant={room().project_origin === "created" ? "default" : "secondary"}>
                  {room().project_origin === "created" ? "created" : "attached"}
                </Badge>
                <Show when={archived()}>
                  <Badge variant="secondary">archived</Badge>
                </Show>
              </div>
              <Show when={archived()}>
                <div class="rounded-lg border border-border bg-background px-2.5 py-2 text-[11px] text-muted-foreground">
                  This room is archived and read-only. Its history and links stay here for reference.
                </div>
              </Show>
              <div class="rounded-xl border border-border bg-background p-3 text-xs">
                <div class="text-[10px] uppercase tracking-wide text-muted-foreground">Working directory</div>
                <div class="mt-0.5 break-all font-mono text-[11px] text-foreground">{room().cwd}</div>
              </div>
              <Show when={prs().length > 0}>
                <div class="space-y-1.5">
                  <div class="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Linked PRs</div>
                  <For each={prs()} keyed={(p) => p.pr.id}>
                    {(item) =>
                      linkButton(
                        () => props.onSelect({ kind: "pr", id: item().pr.id }),
                        <>
                          <span class="min-w-0 truncate font-medium text-foreground">{item().pr.title || prTitle(item().pr.id)}</span>
                          <Badge variant={lifecycleVariant(prLifecycleOf(item().pr))}>
                            {prLifecycleOf(item().pr)}
                          </Badge>
                        </>,
                      )
                    }
                  </For>
                </div>
              </Show>
              <Show when={repos().length > 0}>
                <div class="space-y-1.5">
                  <div class="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Linked repos</div>
                  <For each={repos()} keyed={(r) => r.repo_key}>
                    {(repo) =>
                      linkButton(
                        () => props.onSelect({ kind: "repo", id: repo().repo_key }),
                        <>
                          <span class="min-w-0 truncate font-medium text-foreground">{repo().label}</span>
                          <PhosphorIcon name="folders" class="h-3.5 w-3.5 text-muted-foreground" />
                        </>,
                      )
                    }
                  </For>
                </div>
              </Show>
              <div class="flex flex-col gap-2">
                <Show when={!archived()}>
                  <UiButton
                    size="lg"
                    class="w-full"
                    onClick={() => {
                      props.onClose();
                      nav.select({ kind: "room", id: room().room_id });
                    }}
                  >
                    Open room
                  </UiButton>
                </Show>
                <Show when={room().project_origin === "attached"} fallback={
                  <div class="text-[11px] text-muted-foreground">
                    Created in this project — this room cannot be detached.
                  </div>
                }>
                  <UiButton
                    size="lg"
                    variant="outline"
                    class="w-full"
                    disabled={busy()}
                    onClick={() =>
                      props.onRequestDetach({
                        kind: "room",
                        id: room().room_id,
                        label: projectRoomTitle(room()),
                      })
                    }
                  >
                    Detach from project
                  </UiButton>
                </Show>
              </div>
            </div>
          );
        }}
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
