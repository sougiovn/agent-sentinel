import { For, Show, createEffect, createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
import { useNavigation } from "../../app/navigation";
import { prHash, type RouteSelection } from "../../app/route-selection";
import { useToasts } from "../../app/toasts";
import { LeashLoader } from "../../components/LeashLoader";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, INPUT_CLS, TEXTAREA_CLS, UiButton } from "../../components/primitives";
import { SplitView } from "../../components/SplitView";
import { DetailHeader, EmptyState, LIST_ROW_CLS, ListHeader, ListSkeleton, listRowState } from "../../components/panes";
import { useDaemon, useProjects } from "../../daemon/context";
import type { ProjectDetail, ProjectStatus, ProjectSummary } from "../../daemon/generated/protocol";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { errorMessage, formatRelativeTime, repoGroupFromPrId } from "../../lib/format";
import { ArtifactSection, artifactDeepLink } from "../chat/ArtifactList";
import { useFeatures } from "../context";
import { prLifecycleOf } from "../prs/grouping";
import {
  AttachExistingOverlay,
  CreateProjectOverlay,
  ProjectDetachDialog,
  ReopenConfirmOverlay,
} from "./ProjectDialogs";
import { ProjectGraph, ProjectGroupedList } from "./ProjectGraph";
import { ProjectNodePanel } from "./ProjectNodePanel";
import {
  attentionKindLabel,
  attentionKindVariant,
  filterProjectsByStatus,
  projectNodeKey,
  projectStatusLabel,
  projectStatusVariant,
  type ProjectNodeRef,
} from "./grouping";

const STATUS_FILTERS: ProjectStatus[] = ["open", "completed", "canceled"];
const MIN_INLINE_DETAIL_WIDTH = 600;

function nodeExistsInDetail(detail: ProjectDetail, node: ProjectNodeRef): boolean {
  switch (node.kind) {
    case "project":
      return detail.project.id === node.id;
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

function ProjectsList(props: { selection: RouteSelection; onNew: () => void }) {
  const daemon = useDaemon();
  const projects = useProjects();
  const [status, setStatus] = createSignal<ProjectStatus>("open");
  const filtered = createMemo(() => filterProjectsByStatus(projects(), status()));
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
      <div class="scroll-touch min-h-0 flex-1 space-y-2 overflow-x-hidden overflow-y-auto px-3 py-3">
        <Show
          when={filtered().length > 0}
          fallback={
            <Show when={daemon.state.loaded} fallback={<ListSkeleton label="Loading projects" />}>
              <EmptyState>
                <div class="space-y-2">
                  <div>No {projectStatusLabel(status()).toLowerCase()} projects.</div>
                  <UiButton size="sm" onClick={() => props.onNew()}>
                    + New Project
                  </UiButton>
                </div>
              </EmptyState>
            </Show>
          }
        >
          <For each={filtered()} keyed={(p) => p.id}>
            {(project) => (
              <ProjectListRow
                project={project()}
                selected={props.selection.selected() === project().id}
                onSelect={() =>
                  props.selection.select(project().id, { replace: props.selection.selected() !== null })
                }
              />
            )}
          </For>
        </Show>
      </div>
    </div>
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

export function ProjectsView(props: { selection: RouteSelection }) {
  const daemon = useDaemon();
  const nav = useNavigation();
  const toasts = useToasts();
  const bp = useBreakpoint();
  const newSession = useFeatures().newSession;
  const sel = props.selection;

  const [detail, setDetail] = createSignal<ProjectDetail | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [createOpen, setCreateOpen] = createSignal(false);
  const [attachExistingOpen, setAttachExistingOpen] = createSignal(false);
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
  const [titleDraft, setTitleDraft] = createSignal("");
  const [descriptionDraft, setDescriptionDraft] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [statusBusy, setStatusBusy] = createSignal(false);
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

  const onDetailKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !inlineLayout() || !selectedNode()) return;
    if (document.querySelector('[role="dialog"], [role="listbox"], [role="menu"]')) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.isContentEditable || target.closest("input, textarea, select, [contenteditable]")) return;
    if (
      target.closest("[data-project-node-panel]") ||
      target.closest("[data-project-graph]") ||
      target.closest("[data-project-grouped-list]")
    ) {
      e.preventDefault();
      e.stopPropagation();
      setSelectedNode(null);
    }
  };

  async function loadDetail(id: string | null, options: { silent?: boolean } = {}) {
    const current = ++seq;
    if (!id) {
      setDetail(null);
      setError(null);
      setLoading(false);
      return;
    }
    if (!options.silent || detail()?.project.id !== id) setLoading(true);
    setError(null);
    try {
      const next = await daemon.api.getProject(id);
      if (current !== seq) return;
      setDetail(next);
    } catch (err) {
      if (current !== seq) return;
      if (!options.silent) {
        setDetail(null);
        setError(errorMessage(err));
      }
    } finally {
      if (current === seq) setLoading(false);
    }
  }

  createEffect(
    () => sel.selected(),
    (id) => {
      setSelectedNode(null);
      setPendingNodeKey(null);
      void loadDetail(id);
    },
  );

  // Keep the open detail fresh while attention, PRs, sessions or rooms change.
  onCleanup(
    daemon.onEvent((ev) => {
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
          if (id) void loadDetail(id, { silent: true });
          break;
        }
      }
    }),
  );

  createEffect(
    () => detail()?.project.id,
    () => {
      const p = untrack(detail)?.project;
      if (!p) return;
      setTitleDraft(p.title);
      setDescriptionDraft(p.description);
    },
  );

  const dirty = () => {
    const p = detail()?.project;
    if (!p) return false;
    return titleDraft().trim() !== p.title || descriptionDraft().trim() !== p.description;
  };

  function applyDetail(updated: ProjectDetail) {
    if (sel.selected() === updated.project.id) setDetail(updated);
    void daemon.refreshProjects();
  }

  async function saveDetails() {
    const p = detail()?.project;
    if (!p || saving() || !dirty()) return;
    const title = titleDraft().trim();
    if (!title) {
      toasts.error("Project title is required");
      return;
    }
    setSaving(true);
    try {
      const updated = await daemon.api.updateProject(p.id, {
        title,
        description: descriptionDraft().trim(),
      });
      applyDetail(updated);
      setTitleDraft(updated.project.title);
      setDescriptionDraft(updated.project.description);
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function changeStatus(status: ProjectStatus) {
    const p = detail()?.project;
    if (!p || statusBusy() || status === p.status) return;
    setStatusBusy(true);
    try {
      const updated = await daemon.api.updateProject(p.id, { status });
      applyDetail(updated);
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setStatusBusy(false);
    }
  }

  function launchNew(mode: "acp" | "room", reopen: boolean) {
    const d = detail();
    if (!d) return;
    const projectId = d.project.id;
    const cwd = d.repos.flatMap((r) => r.local_paths)[0];
    newSession.open({
      projectId,
      mode,
      reopenProject: reopen || undefined,
      cwd,
      onCreated: (created) => {
        setPendingNodeKey(projectNodeKey(created.kind, created.id));
        setSelectedNode(created);
        void loadDetail(projectId, { silent: true });
        void daemon.refreshProjects();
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
    return d && d.project.id === activeId() ? d : null;
  };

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
    else if (item.pr_id) nav.open(prHash(item.pr_id));
  };

  return (
    <div data-view-root="projects" class="flex h-full min-h-0 flex-col">
      <SplitView
        railId="projects"
        list={<ProjectsList selection={sel} onNew={() => setCreateOpen(true)} />}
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
                  onKeyDown={onDetailKeyDown}
                  class={[
                    "min-w-0",
                    inlineLayout()
                      ? "flex h-full min-h-0 flex-1 flex-row overflow-hidden"
                      : "flex min-h-0 flex-1 flex-col",
                  ].join(" ")}
                >
                  <div data-project-main="" class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                    <header class="safe-top-header shrink-0 space-y-2.5 border-b border-border bg-card px-3.5 pb-3 pointer-fine:pb-2.5">
                    <div class="flex items-center gap-2">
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
                      <div class="min-w-0 flex-1">
                        <div class="font-mono text-[11px] text-muted-foreground">Project</div>
                        <div class="flex flex-wrap items-center gap-1.5">
                          <Badge variant={projectStatusVariant(d().project.status)}>
                            {projectStatusLabel(d().project.status)}
                          </Badge>
                          <Show when={d().project.attention_count > 0}>
                            <Badge variant="warning">{d().project.attention_count} needs attention</Badge>
                          </Show>
                        </div>
                      </div>
                      <div class="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                        <UiButton variant="secondary" size="sm" disabled={statusBusy()} onClick={() => void loadDetail(d().project.id, { silent: true })}>
                          <PhosphorIcon name="arrows-clockwise" class="h-3.5 w-3.5" />
                        </UiButton>
                      </div>
                    </div>

                    <div class="space-y-2">
                      <div class="flex flex-wrap items-end gap-2">
                        <label class="min-w-[180px] flex-1 space-y-1">
                          <span class="block text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Title</span>
                          <input
                            type="text"
                            aria-label="Project title"
                            data-project-title-input=""
                            value={titleDraft()}
                            onInput={(e) => setTitleDraft(e.currentTarget.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void saveDetails();
                              }
                            }}
                            maxlength={200}
                            class={INPUT_CLS}
                          />
                        </label>
                        <label class="space-y-1">
                          <span class="block text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Status</span>
                          <select
                            aria-label="Project status"
                            data-project-status-select=""
                            value={d().project.status}
                            disabled={statusBusy()}
                            onChange={(e) => void changeStatus(e.currentTarget.value as ProjectStatus)}
                            class="h-[34px] rounded-md border border-input bg-background px-2.5 text-[16px] text-foreground pointer-fine:text-xs pointer-coarse:h-10"
                          >
                            <option value="open">Open</option>
                            <option value="completed">Completed</option>
                            <option value="canceled">Canceled</option>
                          </select>
                        </label>
                      </div>
                      <label class="block space-y-1">
                        <span class="block text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Description</span>
                        <textarea
                          aria-label="Project description"
                          data-project-description-input=""
                          value={descriptionDraft()}
                          onInput={(e) => setDescriptionDraft(e.currentTarget.value)}
                          rows={2}
                          placeholder="Add a short description…"
                          class={TEXTAREA_CLS}
                        />
                      </label>
                      <Show when={dirty()}>
                        <div class="flex justify-end gap-1.5">
                          <UiButton
                            variant="ghost"
                            size="sm"
                            disabled={saving()}
                            onClick={() => {
                              setTitleDraft(d().project.title);
                              setDescriptionDraft(d().project.description);
                            }}
                          >
                            Cancel
                          </UiButton>
                          <button
                            type="button"
                            data-project-save=""
                            disabled={saving()}
                            onClick={() => void saveDetails()}
                            class="inline-flex h-7 cursor-pointer touch-manipulation items-center justify-center gap-1.5 rounded-md bg-action px-2.5 text-xs font-medium text-action-foreground shadow-xs transition-colors hover:bg-action-hover active:bg-action-hover disabled:pointer-events-none disabled:opacity-50 pointer-coarse:h-8"
                          >
                            {saving() ? (
                              <>
                                <LeashLoader class="h-4 w-4" /> Saving…
                              </>
                            ) : (
                              "Save"
                            )}
                          </button>
                        </div>
                      </Show>
                    </div>
                  </header>

                  <div class="scroll-touch min-h-0 flex-1 space-y-4 overflow-y-auto px-3.5 py-3">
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
                      onOpen={(artifact) => nav.open(artifactDeepLink(artifact))}
                    />

                    <section class="space-y-2">
                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <h2 class="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Project map</h2>
                        <div role="tablist" aria-label="Project view mode" class="inline-flex rounded-lg border border-border bg-background p-0.5">
                          <For each={["graph", "list"] as const}>
                            {(mode) => (
                              <button
                                type="button"
                                role="tab"
                                data-project-view-mode={mode}
                                aria-selected={viewMode() === mode ? "true" : "false"}
                                onClick={() => setViewMode(mode)}
                                class={[
                                  "cursor-pointer touch-manipulation rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors",
                                  viewMode() === mode ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground",
                                ].join(" ")}
                              >
                                {mode === "graph" ? "Graph" : "Grouped List"}
                              </button>
                            )}
                          </For>
                        </div>
                      </div>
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
                        />
                      </Show>
                    </section>
                  </div>
                  </div>

                  <ProjectNodePanel
                    mode={inlineLayout() ? "inline" : bp.isWide() ? "drawer" : "sheet"}
                    hostWidth={detailWidth}
                    node={selectedNode()}
                    detail={d()}
                    onClose={() => setSelectedNode(null)}
                    onSelect={setSelectedNode}
                    onRequestDetach={(target) => {
                      if (!inlineLayout()) setSelectedNode(null);
                      setDetachTarget({ projectId: d().project.id, ...target });
                    }}
                    onChanged={() => void loadDetail(d().project.id, { silent: true })}
                  />
                </div>
              )}
            </Show>
          </>
        }
      />

      <CreateProjectOverlay
        open={createOpen()}
        onOpenChange={setCreateOpen}
        onCreated={(created) => {
          applyDetail(created);
          sel.select(created.project.id, { replace: sel.selected() !== null });
        }}
      />
      <AttachExistingOverlay
        open={attachExistingOpen()}
        onOpenChange={setAttachExistingOpen}
        detail={projectDetail()}
        onAttached={applyDetail}
      />
      <Show when={detachTarget()}>
        {(target) => (
          <ProjectDetachDialog
            open={detachTarget() !== null}
            onOpenChange={(open) => {
              if (!open) setDetachTarget(null);
            }}
            projectId={target().projectId}
            target={{ kind: target().kind, id: target().id, label: target().label }}
            onDetached={applyDetail}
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
