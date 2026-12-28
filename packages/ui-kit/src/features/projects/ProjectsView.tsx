import { For, Show, createEffect, createMemo, createSignal, onCleanup, onSettled } from "solid-js";
import { useNavigation } from "../../app/navigation";
import { prHash, type RouteSelection } from "../../app/route-selection";
import { useToasts } from "../../app/toasts";
import { useHeaderActions } from "../../components/chrome";
import { HostSection } from "../../components/HostSection";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, UiButton } from "../../components/primitives";
import { SplitView } from "../../components/SplitView";
import { DetailHeader, EmptyState, LIST_ROW_CLS, ListHeader, ListSkeleton, listRowState } from "../../components/panes";
import { useDaemon, useProjects } from "../../daemon/context";
import type { ProjectDetail, ProjectStatus, ProjectSummary } from "../../daemon/generated/protocol";
import {
  archiveRoomLocally,
  archiveSessionLocally,
  restoreRoomLocally,
  restoreSessionLocally,
} from "../../daemon/state";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { useHotkeys } from "../../hooks/useHotkeys";
import { errorMessage, formatRelativeTime, repoGroupFromPrId } from "../../lib/format";
import { ArtifactSection, artifactDeepLink } from "../chat/ArtifactList";
import { hasOpenInlineActionsRail } from "../chat/ChatActions";
import { useFeatures } from "../context";
import { prLifecycleOf } from "../prs/grouping";
import {
  AttachExistingOverlay,
  CreateProjectOverlay,
  ProjectDetachDialog,
  ProjectNodeRenameOverlay,
  ReopenConfirmOverlay,
  type ProjectNodeRenameTarget,
} from "./ProjectDialogs";
import { ProjectBreadcrumb } from "./ProjectBreadcrumb";
import { ProjectDescription } from "./ProjectDescription";
import { ProjectGraph, ProjectGroupedList } from "./ProjectGraph";
import { ProjectNodePanel } from "./ProjectNodePanel";
import type { ProjectHeaderController } from "./projectHeader";
import {
  attentionKindLabel,
  attentionKindVariant,
  filterProjectsByStatus,
  projectNodeKey,
  projectRoomTitle,
  projectSessionTitle,
  projectStatusLabel,
  projectStatusVariant,
  type ProjectNodeRef,
} from "./grouping";

const STATUS_FILTERS: ProjectStatus[] = ["open", "completed", "canceled"];
const MIN_INLINE_DETAIL_WIDTH = 600;

function nodeExistsInDetail(detail: ProjectDetail, node: ProjectNodeRef): boolean {
  switch (node.kind) {
    case "session":
      return detail.sessions.some((s) => s.session_id === node.id);
    case "room":
      return detail.rooms.some((r) => r.room_id === node.id);
    case "pr":
      return detail.prs.some((p) => p.pr.id === node.id);
    case "repo":
      return detail.repos.some((r) => r.repo_key === node.id);
  }
}

function ProjectListRow(props: { project: ProjectSummary; selected: boolean; onSelect: () => void }) {
  const p = () => props.project;
  return (
    <button
      type="button"
      data-project-id={p().id}
      data-project-status={p().status}
      aria-current={props.selected ? "true" : undefined}
      onClick={() => props.onSelect()}
      class={[LIST_ROW_CLS, "space-y-1.5", listRowState(props.selected)].join(" ")}
    >
      <div class="flex items-start justify-between gap-2">
        <span class="min-w-0 truncate text-sm font-semibold text-foreground pointer-fine:text-xs">{p().title}</span>
        <div class="flex shrink-0 items-center gap-1">
          <Show when={p().attention_count > 0}>
            <Badge variant="warning" title="Needs attention">
              {p().attention_count}
            </Badge>
          </Show>
          <Badge variant={projectStatusVariant(p().status)}>{projectStatusLabel(p().status)}</Badge>
        </div>
      </div>
      <Show when={p().description}>
        <div class="line-clamp-2 text-[11px] text-muted-foreground">{p().description}</div>
      </Show>
      <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-muted-foreground">
        <span>
          {p().session_count} session{p().session_count === 1 ? "" : "s"}
        </span>
        <span>·</span>
        <span>
          {p().pr_open_count} open / {p().pr_merged_count} merged PR{p().pr_open_count + p().pr_merged_count === 1 ? "" : "s"}
        </span>
        <span>·</span>
        <span>
          {p().repo_count} repo{p().repo_count === 1 ? "" : "s"}
        </span>
        <span class="ml-auto shrink-0">updated {formatRelativeTime(p().updated_at)}</span>
      </div>
    </button>
  );
}

function ProjectsList(props: { selection: RouteSelection; onNew: (hostId?: string) => void }) {
  const daemon = useDaemon();
  const projects = useProjects();
  const [status, setStatus] = createSignal<ProjectStatus>("open");
  const countFor = (s: ProjectStatus) => projects().filter((p) => p.status === s).length;

  return (
    <div data-project-list="" class="flex min-h-0 min-w-0 flex-1 flex-col">
      <ListHeader
        title="Projects"
        count={projects().length}
        actions={
          <>
            <UiButton variant="secondary" size="sm" title="Refresh projects" onClick={() => void daemon.refreshProjects()}>
              <PhosphorIcon name="arrows-clockwise" class="h-3.5 w-3.5" />
            </UiButton>
            <UiButton size="sm" onClick={() => props.onNew()}>
              <PhosphorIcon name="plus" class="h-3.5 w-3.5" /> New Project
            </UiButton>
          </>
        }
      >
        <div role="tablist" aria-label="Project status" class="mt-2 flex flex-wrap items-center gap-1.5">
          <For each={STATUS_FILTERS}>
            {(s) => (
              <button
                type="button"
                role="tab"
                data-project-filter={s}
                aria-selected={status() === s ? "true" : "false"}
                onClick={() => setStatus(s)}
                class={[
                  "cursor-pointer touch-manipulation rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors pointer-coarse:px-3 pointer-coarse:py-1.5",
                  status() === s
                    ? "border-primary bg-accent text-foreground"
                    : "border-border bg-background text-muted-foreground hover:bg-muted",
                ].join(" ")}
              >
                {projectStatusLabel(s)} ({countFor(s)})
              </button>
            )}
          </For>
        </div>
      </ListHeader>
      <div class="scroll-touch min-h-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto px-3 py-3">
        <For each={daemon.hosts()} keyed={(h) => h.id}>
          {(host) => {
            const hostState = () => daemon.stateFor(host().id);
            const hostProjects = createMemo(() => filterProjectsByStatus(hostState().projects, status()));
            return (
              <HostSection
                view="projects"
                host={host()}
                count={hostProjects().length}
                bare={!daemon.hasRemotes()}
                bodyClass="space-y-2"
                action={
                  <Show when={host().isLocal || daemon.hostStore(host().id) !== null}>
                    <button
                      type="button"
                      title={`New project on ${host().name}`}
                      aria-label={`New project on ${host().name}`}
                      onClick={() => props.onNew(host().id)}
                      class="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <PhosphorIcon name="plus" class="h-3 w-3" />
                    </button>
                  </Show>
                }
              >
                <Show
                  when={hostProjects().length > 0}
                  fallback={
                    <Show
                      when={hostState().loaded}
                      fallback={
                        <ListSkeleton
                          label={daemon.hasRemotes() ? `Loading projects on ${host().name}` : "Loading projects"}
                          rows={daemon.hasRemotes() ? 2 : 5}
                        />
                      }
                    >
                      <Show
                        when={!daemon.hasRemotes()}
                        fallback={
                          <div class="px-2 py-2 text-xs text-muted-foreground">
                            No {projectStatusLabel(status()).toLowerCase()} projects.
                          </div>
                        }
                      >
                        <EmptyState>
                          <div class="space-y-2">
                            <div>No {projectStatusLabel(status()).toLowerCase()} projects.</div>
                            <UiButton size="sm" onClick={() => props.onNew(host().id)}>
                              + New Project
                            </UiButton>
                          </div>
                        </EmptyState>
                      </Show>
                    </Show>
                  }
                >
                  <For each={hostProjects()} keyed={(p) => p.id}>
                    {(project) => (
                      <ProjectListRow
                        project={project()}
                        selected={
                          props.selection.selected() === project().id &&
                          props.selection.selectedHost() === host().id
                        }
                        onSelect={() =>
                          props.selection.select(project().id, {
                            hostId: host().id,
                            replace: props.selection.selected() !== null,
                          })
                        }
                      />
                    )}
                  </For>
                </Show>
              </HostSection>
            );
          }}
        </For>
      </div>
    </div>
  );
}

function ProjectRefreshButton(props: { onClick: () => void }) {
  return (
    <button
      type="button"
      data-project-refresh=""
      aria-label="Refresh project"
      title="Refresh project"
      onClick={() => props.onClick()}
      class="inline-flex h-7 w-7 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-md border border-border bg-secondary text-secondary-foreground shadow-xs transition-colors hover:bg-accent active:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:h-8 pointer-coarse:w-8"
    >
      <PhosphorIcon name="arrows-clockwise" class="h-3.5 w-3.5" />
    </button>
  );
}

function StatCard(props: { label: string; value: string; sub?: string; attr: string }) {
  return (
    <div data-project-stat={props.attr} class="min-w-0 rounded-xl border border-border bg-card px-3 py-2">
      <div class="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{props.label}</div>
      <div class="mt-0.5 truncate text-sm font-semibold text-foreground">{props.value}</div>
      <Show when={props.sub}>
        <div class="truncate text-[10px] text-muted-foreground">{props.sub}</div>
      </Show>
    </div>
  );
}

export function ProjectsView(props: { selection: RouteSelection; header: ProjectHeaderController }) {
  const daemon = useDaemon();
  const nav = useNavigation();
  const toasts = useToasts();
  const bp = useBreakpoint();
  const newSession = useFeatures().newSession;
  const sel = props.selection;
  const detail = props.header.detail;

  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [createOpen, setCreateOpen] = createSignal(false);
  const [createHostId, setCreateHostId] = createSignal<string | undefined>(undefined);
  const [attachExistingOpen, setAttachExistingOpen] = createSignal(false);
  const activeHostId = () => sel.selectedHost();
  const [selectedNode, setSelectedNode] = createSignal<ProjectNodeRef | null>(null);
  const [pendingNodeKey, setPendingNodeKey] = createSignal<string | null>(null);
  const [detachTarget, setDetachTarget] = createSignal<{
    projectId: string;
    kind: "session" | "room";
    id: string;
    label: string;
  } | null>(null);
  const [reopenAction, setReopenAction] = createSignal<{ mode: "acp" | "room"; action: string } | null>(null);
  const [viewMode, setViewMode] = createSignal<"graph" | "list">("graph");
  const [graphFullscreen, setGraphFullscreen] = createSignal(false);
  const [renameTarget, setRenameTarget] = createSignal<ProjectNodeRenameTarget | null>(null);
  const [detailEl, setDetailEl] = createSignal<HTMLDivElement | null>(null);
  const [detailWidth, setDetailWidth] = createSignal(0);

  let seq = 0;

  createEffect(
    () => detailEl(),
    (el) => {
      if (!el) {
        setDetailWidth(0);
        return;
      }
      const measure = () => {
        const w = el.getBoundingClientRect().width;
        if (w > 0) setDetailWidth(w);
      };
      measure();
      if (typeof ResizeObserver === "undefined") return;
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      onCleanup(() => ro.disconnect());
    },
  );

  const inlineLayout = () =>
    bp.isWide() && (detailWidth() === 0 || detailWidth() >= MIN_INLINE_DETAIL_WIDTH);

  useHotkeys([
    {
      combo: "escape",
      allowInEditable: true,
      when: (e) =>
        !e.defaultPrevented &&
        !document.querySelector('[role="dialog"], [role="listbox"], [role="menu"]') &&
        !hasOpenInlineActionsRail() &&
        (graphFullscreen() || (inlineLayout() && selectedNode() !== null)),
      handler: () => {
        if (graphFullscreen()) {
          setGraphFullscreen(false);
          return;
        }
        setSelectedNode(null);
      },
    },
  ]);

  async function loadDetail(id: string | null, hostId: string, options: { silent?: boolean } = {}) {
    const current = ++seq;
    if (!id) {
      props.header.setDetail(null, hostId);
      setError(null);
      setLoading(false);
      return;
    }
    if (!daemon.hostStore(hostId)) {
      setLoading(true);
      setError(null);
      return;
    }
    if (!options.silent || detail()?.project.id !== id || props.header.detailHost() !== hostId) setLoading(true);
    setError(null);
    try {
      const next = await daemon.apiFor(hostId).getProject(id);
      if (current !== seq) return;
      props.header.setDetail(next, hostId);
    } catch (err) {
      if (current !== seq) return;
      if (!options.silent) {
        props.header.setDetail(null, hostId);
        setError(errorMessage(err));
      }
    } finally {
      if (current === seq) setLoading(false);
    }
  }

  createEffect(
    () => ({ id: sel.selected(), hostId: sel.selectedHost(), ready: daemon.hostStore(sel.selectedHost()) !== null }),
    ({ id, hostId }) => {
      setSelectedNode(null);
      setPendingNodeKey(null);
      setGraphFullscreen(false);
      setRenameTarget(null);
      props.header.resetDescriptionEditing();
      void loadDetail(id, hostId);
    },
  );

  // Keep the open detail fresh while attention, PRs, sessions or rooms change on its host.
  onCleanup(
    daemon.onEvent((ev, evHostId) => {
      if (evHostId !== sel.selectedHost()) return;
      switch (ev.type) {
        case "projects_changed":
        case "artifacts_changed":
        case "prs_changed":
        case "session_updated":
        case "session_removed":
        case "room_updated":
        case "room_removed":
        case "approval_requested":
        case "approval_resolved":
        case "elicitation_requested":
        case "elicitation_resolved": {
          const id = sel.selected();
          if (id) void loadDetail(id, evHostId, { silent: true });
          break;
        }
      }
    }),
  );

  const applyDetail = (updated: ProjectDetail, hostId = activeHostId()) => props.header.applyDetail(updated, hostId);

  function launchNew(mode: "acp" | "room", reopen: boolean) {
    const d = detail();
    if (!d) return;
    const projectId = d.project.id;
    const hid = activeHostId();
    const cwd = d.repos.flatMap((r) => r.local_paths)[0];
    newSession.open({
      hostId: hid,
      projectId,
      mode,
      reopenProject: reopen || undefined,
      cwd,
      onCreated: (created) => {
        setPendingNodeKey(projectNodeKey(created.kind, created.id));
        setSelectedNode(created);
        void loadDetail(projectId, hid, { silent: true });
        void daemon.refreshProjects(hid);
      },
    });
  }

  function requestNew(mode: "acp" | "room") {
    const d = detail();
    if (!d) return;
    if (d.project.status === "open") {
      launchNew(mode, false);
      return;
    }
    setReopenAction({
      mode,
      action: mode === "room" ? "create a new room" : "create a new session",
    });
  }

  onSettled(() => sel.syncHash());

  const activeId = () => sel.selected();
  const projectDetail = () => {
    const d = detail();
    return d && d.project.id === activeId() && props.header.detailHost() === activeHostId() ? d : null;
  };

  const refreshProject = () => {
    const d = projectDetail();
    if (d) void loadDetail(d.project.id, activeHostId(), { silent: true });
  };

  const beginRenameNode = (node: { kind: "session" | "room"; id: string }) => {
    const d = projectDetail();
    if (!d) return;
    if (node.kind === "session") {
      const session = d.sessions.find((s) => s.session_id === node.id);
      if (session) setRenameTarget({ kind: "session", id: node.id, title: projectSessionTitle(session) });
    } else {
      const room = d.rooms.find((r) => r.room_id === node.id);
      if (room) setRenameTarget({ kind: "room", id: node.id, title: projectRoomTitle(room) });
    }
  };

  const markProjectNodeArchived = (
    node: { kind: "session" | "room"; id: string },
    archivedAt: number,
  ) => {
    const current = projectDetail();
    if (!current) return;
    props.header.setDetail({
      ...current,
      sessions:
        node.kind === "session"
          ? current.sessions.map((s) =>
              s.session_id === node.id
                ? { ...s, archived_at: s.archived_at ?? archivedAt, status: "exited" }
                : s,
            )
          : current.sessions,
      rooms:
        node.kind === "room"
          ? current.rooms.map((r) => (r.room_id === node.id ? { ...r, archived_at: r.archived_at ?? archivedAt } : r))
          : current.rooms,
    });
  };

  const archiveProjectNode = async (node: { kind: "session" | "room"; id: string }) => {
    const d = projectDetail();
    if (!d) return;
    const hid = activeHostId();
    const hostState = daemon.stateFor(hid);
    const archivedAt = Date.now();
    const previousSession =
      node.kind === "session" ? hostState.sessions.find((s) => s.id === node.id) : undefined;
    const previousRoom = node.kind === "room" ? hostState.rooms.find((r) => r.id === node.id) : undefined;
    // Switch an open chat to its archived read-only state right away; the graph and detail refresh
    // once the daemon confirms the archive.
    if (node.kind === "session") {
      daemon.update((state) => archiveSessionLocally(state, node.id, archivedAt), hid);
    } else {
      daemon.update((state) => archiveRoomLocally(state, node.id, archivedAt), hid);
    }
    try {
      const api = daemon.apiFor(hid);
      if (node.kind === "session") {
        await api.stopSession(node.id);
      } else {
        await api.deleteRoom(node.id);
      }
      markProjectNodeArchived(node, archivedAt);
      void daemon.refreshProjects(hid);
      await loadDetail(d.project.id, hid, { silent: true });
    } catch (err) {
      if (node.kind === "session") {
        if (previousSession) daemon.update((state) => restoreSessionLocally(state, previousSession), hid);
      } else if (previousRoom) {
        daemon.update((state) => restoreRoomLocally(state, previousRoom), hid);
      }
      toasts.error(errorMessage(err));
      void loadDetail(d.project.id, hid, { silent: true });
    }
  };

  useHeaderActions(() => (
    <Show when={bp.isWide() ? projectDetail() : null}>
      <ProjectRefreshButton onClick={refreshProject} />
    </Show>
  ));

  // Clear the selected node when a refresh removes it from the detail. A freshly created
  // session or room stays selected while its detail refresh is still in flight.
  createEffect(
    () => ({ detail: projectDetail(), node: selectedNode() }),
    ({ detail: d, node }) => {
      if (!node) {
        setPendingNodeKey(null);
        return;
      }
      if (!d) return;
      if (nodeExistsInDetail(d, node)) {
        setPendingNodeKey(null);
        return;
      }
      if (pendingNodeKey() === projectNodeKey(node.kind, node.id)) return;
      setSelectedNode(null);
    },
  );

  const attentionTarget = (item: ProjectDetail["attention"][number]) => {
    if (item.room_id) setSelectedNode({ kind: "room", id: item.room_id });
    else if (item.session_id) setSelectedNode({ kind: "session", id: item.session_id });
    else if (item.pr_id) nav.open(prHash(item.pr_id, activeHostId()));
  };

  const openCreate = (hostId?: string) => {
    setCreateHostId(hostId);
    setCreateOpen(true);
  };

  return (
    <div data-view-root="projects" class="flex h-full min-h-0 flex-col">
      <SplitView
        railId="projects"
        list={<ProjectsList selection={sel} onNew={openCreate} />}
        hasDetail={sel.selected() !== null}
        onBack={() => sel.back()}
        listWidth="w-80 xl:w-96"
        empty={
          <div class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <h2 class="text-base font-semibold">Projects</h2>
            <p class="max-w-md text-xs text-muted-foreground">
              Group sessions, rooms, pull requests and repositories into a project to track progress, attention items and
              their relationships.
            </p>
            <UiButton onClick={() => setCreateOpen(true)}>+ New Project</UiButton>
          </div>
        }
        detail={
          <>
            <Show
              when={projectDetail()}
              fallback={
                <Show
                  when={activeId() && loading()}
                  fallback={
                    <div class="flex min-h-0 flex-1 flex-col">
                      <DetailHeader
                        onBack={bp.isWide() ? undefined : () => sel.back()}
                        eyebrow="Project"
                        title="Unable to load project"
                      />
                      <div class="p-4">
                        <EmptyState>{error() || "This project is not available."}</EmptyState>
                      </div>
                    </div>
                  }
                >
                  <div data-project-detail-loading="" class="flex min-h-0 flex-1 flex-col">
                    <DetailHeader
                      onBack={bp.isWide() ? undefined : () => sel.back()}
                      eyebrow="Project"
                      title="Project"
                    />
                    <div class="p-4">
                      <ListSkeleton label="Loading project" rows={4} />
                    </div>
                  </div>
                </Show>
              }
            >
              {(d) => (
                <div
                  ref={setDetailEl}
                  data-project-detail={d().project.id}
                  class={[
                    "min-w-0",
                    inlineLayout()
                      ? "flex h-full min-h-0 flex-1 flex-row overflow-hidden"
                      : "flex min-h-0 flex-1 flex-col",
                  ].join(" ")}
                >
                  <div data-project-main="" class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                    <header
                      class={[
                        "safe-top-header shrink-0 border-b border-border bg-card px-3.5 pb-3 pointer-fine:pb-2.5",
                        graphFullscreen() ? "hidden" : "",
                      ].join(" ")}
                    >
                      <div class="flex items-start gap-2">
                        <Show when={!bp.isWide()}>
                          <button
                            type="button"
                            onClick={() => sel.back()}
                            class="flex h-9 w-9 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-lg bg-secondary text-base text-foreground hover:bg-accent active:bg-accent"
                            aria-label="Back"
                          >
                            <PhosphorIcon name="arrow-left" class="h-4 w-4" />
                          </button>
                        </Show>
                        <div class="min-w-0 flex-1 space-y-2">
                          <Show when={!bp.isWide()}>
                            <ProjectBreadcrumb compact selection={sel} controller={props.header} />
                          </Show>
                          <div class="flex items-start gap-2">
                            <div class="min-w-0 flex-1">
                              <ProjectDescription project={d().project} controller={props.header} />
                            </div>
                            <Show when={d().project.attention_count > 0}>
                              <Badge variant="warning" class="shrink-0">
                                {d().project.attention_count} needs attention
                              </Badge>
                            </Show>
                            <Show when={!bp.isWide()}>
                              <ProjectRefreshButton onClick={refreshProject} />
                            </Show>
                          </div>
                        </div>
                      </div>
                    </header>

                  <div
                    class={[
                      "scroll-touch min-h-0 flex-1",
                      graphFullscreen()
                        ? "flex min-w-0 flex-col overflow-hidden"
                        : "space-y-4 overflow-y-auto px-3.5 py-3",
                    ].join(" ")}
                  >
                    <Show when={!graphFullscreen()}>
                      <div class="grid grid-cols-[repeat(auto-fit,minmax(120px,1fr))] gap-2">
                      <StatCard
                        attr="sessions"
                        label="Sessions"
                        value={String(d().project.session_count)}
                        sub={`${d().project.active_session_count} active`}
                      />
                      <StatCard
                        attr="prs"
                        label="PRs"
                        value={`${d().project.pr_open_count} open`}
                        sub={`${d().project.pr_merged_count} merged · ${d().project.pr_closed_count} closed`}
                      />
                      <StatCard attr="repos" label="Repos" value={String(d().project.repo_count)} />
                      <StatCard
                        attr="artifacts"
                        label="Artifacts"
                        value={String(d().project.artifact_count ?? (d().artifacts ?? []).length)}
                      />
                    </div>

                    <div class="flex flex-wrap gap-2">
                      <UiButton size="md" onClick={() => requestNew("acp")}>
                        <PhosphorIcon name="plus" class="h-3.5 w-3.5" /> New Session
                      </UiButton>
                      <UiButton size="md" variant="secondary" onClick={() => requestNew("room")}>
                        <PhosphorIcon name="plus" class="h-3.5 w-3.5" /> New Room
                      </UiButton>
                      <UiButton size="md" variant="outline" onClick={() => setAttachExistingOpen(true)}>
                        Attach existing
                      </UiButton>
                    </div>

                    <Show when={d().attention.length > 0}>
                      <section data-project-attention="" class="space-y-1.5">
                        <div class="flex items-center justify-between gap-2">
                          <h2 class="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Needs attention</h2>
                          <Badge variant="warning">{d().attention.length}</Badge>
                        </div>
                        <For each={d().attention} keyed={(item) => `${item.kind}:${item.id}:${item.pr_id ?? ""}`}>
                          {(item) => (
                            <button
                              type="button"
                              data-project-attention-item={`${item().kind}:${item().id}`}
                              onClick={() => attentionTarget(item())}
                              class="flex w-full min-w-0 cursor-pointer touch-manipulation items-start justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2 text-left transition-colors hover:bg-accent active:bg-accent"
                            >
                              <div class="min-w-0">
                                <div class="flex flex-wrap items-center gap-1.5">
                                  <Badge variant={attentionKindVariant(item().kind)}>{attentionKindLabel(item().kind)}</Badge>
                                  <span class="text-[10px] text-muted-foreground">{formatRelativeTime(item().created_at)}</span>
                                </div>
                                <div class="mt-1 break-words text-xs font-semibold text-foreground">{item().title}</div>
                                <Show when={item().detail}>
                                  {(txt) => <div class="truncate text-[11px] text-muted-foreground">{txt()}</div>}
                                </Show>
                              </div>
                              <PhosphorIcon name="arrow-right" class="mt-1 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                            </button>
                          )}
                        </For>
                      </section>
                    </Show>

                    <ArtifactSection
                      scope="project"
                      artifacts={d().artifacts ?? []}
                      showOrigin
                      emptyText="No artifacts linked to this project yet."
                      onOpen={(artifact) => nav.open(artifactDeepLink(artifact, activeHostId()))}
                    />
                    </Show>

                    <section class={graphFullscreen() ? "flex min-h-0 min-w-0 flex-1 flex-col" : "space-y-2"}>
                      <Show when={!graphFullscreen()}>
                        <div class="flex flex-wrap items-center justify-between gap-2">
                          <h2 class="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Project map</h2>
                          <div role="tablist" aria-label="Project view mode" class="inline-flex rounded-lg border border-border bg-background p-0.5">
                            <For each={["graph", "list"] as const}>
                              {(mode) => {
                                const label = mode === "graph" ? "Graph" : "Grouped list";
                                return (
                                  <button
                                    type="button"
                                    role="tab"
                                    data-project-view-mode={mode}
                                    aria-label={label}
                                    title={label}
                                    aria-selected={viewMode() === mode ? "true" : "false"}
                                    onClick={() => {
                                      setViewMode(mode);
                                      if (mode === "list") setGraphFullscreen(false);
                                    }}
                                    class={[
                                      "flex h-8 w-8 cursor-pointer touch-manipulation items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:h-9 pointer-coarse:w-9",
                                      viewMode() === mode
                                        ? "bg-accent text-foreground"
                                        : "text-muted-foreground hover:bg-accent hover:text-foreground",
                                    ].join(" ")}
                                  >
                                    <PhosphorIcon name={mode === "graph" ? "graph" : "list"} class="h-4 w-4" />
                                  </button>
                                );
                              }}
                            </For>
                          </div>
                        </div>
                      </Show>
                      <Show
                        when={viewMode() === "graph"}
                        fallback={
                          <ProjectGroupedList
                            detail={d()}
                            selectedKey={selectedNode() ? projectNodeKey(selectedNode()!.kind, selectedNode()!.id) : null}
                            onSelect={setSelectedNode}
                          />
                        }
                      >
                        <ProjectGraph
                          detail={d()}
                          selectedKey={selectedNode() ? projectNodeKey(selectedNode()!.kind, selectedNode()!.id) : null}
                          onSelect={setSelectedNode}
                          fullscreen={graphFullscreen()}
                          onToggleFullscreen={() => setGraphFullscreen((v) => !v)}
                          onRenameNode={beginRenameNode}
                          onArchiveNode={(node) => void archiveProjectNode(node)}
                        />
                      </Show>
                    </section>
                  </div>
                  </div>

                  <ProjectNodePanel
                    mode={inlineLayout() ? "inline" : bp.isWide() ? "drawer" : "sheet"}
                    hostWidth={detailWidth}
                    hostId={activeHostId()}
                    node={selectedNode()}
                    detail={d()}
                    onClose={() => setSelectedNode(null)}
                    onSelect={setSelectedNode}
                    onRequestDetach={(target) => {
                      if (!inlineLayout()) setSelectedNode(null);
                      setDetachTarget({ projectId: d().project.id, ...target });
                    }}
                    onChanged={() => void loadDetail(d().project.id, activeHostId(), { silent: true })}
                  />
                </div>
              )}
            </Show>
          </>
        }
      />

      <CreateProjectOverlay
        open={createOpen()}
        hostId={createHostId()}
        onOpenChange={setCreateOpen}
        onCreated={(created, createdHostId) => {
          applyDetail(created, createdHostId);
          sel.select(created.project.id, { hostId: createdHostId, replace: sel.selected() !== null });
        }}
      />
      <AttachExistingOverlay
        open={attachExistingOpen()}
        hostId={activeHostId()}
        onOpenChange={setAttachExistingOpen}
        detail={projectDetail()}
        onAttached={(updated) => applyDetail(updated, activeHostId())}
      />
      <ProjectNodeRenameOverlay
        target={renameTarget()}
        hostId={activeHostId()}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null);
        }}
        onRenamed={refreshProject}
      />
      <Show when={detachTarget()}>
        {(target) => (
          <ProjectDetachDialog
            open={detachTarget() !== null}
            onOpenChange={(open) => {
              if (!open) setDetachTarget(null);
            }}
            projectId={target().projectId}
            hostId={activeHostId()}
            target={{ kind: target().kind, id: target().id, label: target().label }}
            onDetached={(updated) => applyDetail(updated, activeHostId())}
          />
        )}
      </Show>
      <Show when={reopenAction()}>
        {(action) => (
          <ReopenConfirmOverlay
            open={reopenAction() !== null}
            onOpenChange={(open) => {
              if (!open) setReopenAction(null);
            }}
            projectTitle={projectDetail()?.project.title ?? "This project"}
            status={projectDetail()?.project.status}
            action={action().action}
            onConfirm={() => {
              const next = reopenAction();
              setReopenAction(null);
              if (next) launchNew(next.mode, true);
            }}
          />
        )}
      </Show>
    </div>
  );
}
