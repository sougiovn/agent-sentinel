import { For, Show, createEffect, createMemo, createSignal, untrack } from "solid-js";
import { useNavigation } from "../../app/navigation";
import { projectHash } from "../../app/route-selection";
import { useToasts } from "../../app/toasts";
import { HostPicker } from "../../components/HostSection";
import { LeashLoader } from "../../components/LeashLoader";
import { Overlay } from "../../components/Overlay";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, INPUT_CLS, TEXTAREA_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import { LOCAL_HOST_ID, normalizeHostId } from "../../daemon/hosts";
import type {
  PrListEntry,
  ProjectAttachRequest,
  ProjectDetail,
  ProjectDetachPreview,
  ProjectSummary,
} from "../../daemon/generated/protocol";
import { upsertRoom, upsertSession } from "../../daemon/state";
import { errorMessage, formatRelativeTime, folderName, repoGroupFromPrId, sessionStatusVariant } from "../../lib/format";
import {
  artifactKindIcon,
  artifactKindLabel,
  artifactKindVariant,
  artifactTitle,
  formatArtifactSize,
} from "../artifacts/meta";
import { prLifecycleOf } from "../prs/grouping";
import { projectStatusLabel, projectStatusVariant } from "./grouping";

function isNotOpen(err: unknown): boolean {
  const message = errorMessage(err);
  return message.includes("project_not_open") || message.toLowerCase().includes("pass reopen_project");
}

function lifecycleVariant(pr: PrListEntry) {
  return prLifecycleOf(pr) === "merged" ? "success" : prLifecycleOf(pr) === "closed" ? "secondary" : "info";
}

/** Creates a project, optionally seeding it with an existing session or room. */
export function CreateProjectOverlay(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Target host; fixed when creating from a session/room, selectable otherwise when remotes exist. */
  hostId?: string;
  fromSessionId?: string | null;
  fromRoomId?: string | null;
  onCreated?: (detail: ProjectDetail, hostId: string) => void;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [hostId, setHostId] = createSignal<string>(untrack(() => normalizeHostId(props.hostId)));
  const [title, setTitle] = createSignal("");
  const [description, setDescription] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const hostLocked = () => Boolean(props.fromSessionId || props.fromRoomId);

  createEffect(
    () => ({ open: props.open, hostId: props.hostId }),
    ({ open, hostId: requested }) => {
      if (!open) return;
      setHostId(normalizeHostId(requested));
      setTitle("");
      setDescription("");
    },
  );

  async function submit() {
    const trimmed = title().trim();
    if (!trimmed || busy()) return;
    setBusy(true);
    const targetHost = hostLocked() ? normalizeHostId(props.hostId) : hostId();
    try {
      const detail = await daemon.apiFor(targetHost).createProject({
        title: trimmed,
        description: description().trim() || undefined,
        from_session_id: props.fromSessionId ?? undefined,
        from_room_id: props.fromRoomId ?? undefined,
      });
      void daemon.refreshProjects(targetHost);
      props.onCreated?.(detail, targetHost);
      props.onOpenChange(false);
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Overlay
      open={props.open}
      onOpenChange={(open) => {
        if (!busy()) props.onOpenChange(open);
      }}
      title="New project"
      description="Group sessions, rooms, PRs and repositories under one project."
      size="md"
      footer={
        <>
          <UiButton variant="secondary" size="md" disabled={busy()} onClick={() => props.onOpenChange(false)}>
            Cancel
          </UiButton>
          <UiButton size="md" disabled={busy() || !title().trim()} onClick={() => void submit()}>
            {busy() ? (
              <>
                <LeashLoader class="h-4 w-4" /> Creating…
              </>
            ) : (
              "Create project"
            )}
          </UiButton>
        </>
      }
    >
      <div data-create-project="" class="space-y-4 pb-2">
        <Show when={!hostLocked()}>
          <HostPicker value={hostId()} onChange={setHostId} />
        </Show>
        <Show when={props.fromSessionId || props.fromRoomId}>
          <div class="rounded-xl border border-border bg-background px-3 py-2 text-xs text-muted-foreground">
            The existing {props.fromRoomId ? "room" : "session"} will be attached to this project.
          </div>
        </Show>
        <label class="block space-y-1.5">
          <span class="text-xs font-medium text-muted-foreground">Title</span>
          <input
            type="text"
            aria-label="Project title"
            value={title()}
            onInput={(e) => setTitle(e.currentTarget.value)}
            placeholder="e.g. Auth refactor"
            maxlength={200}
            class={INPUT_CLS}
          />
        </label>
        <label class="block space-y-1.5">
          <span class="text-xs font-medium text-muted-foreground">Description (optional)</span>
          <textarea
            aria-label="Project description"
            value={description()}
            onInput={(e) => setDescription(e.currentTarget.value)}
            rows={3}
            placeholder="What is this project about?"
            class={TEXTAREA_CLS}
          />
        </label>
      </div>
    </Overlay>
  );
}

export type ProjectNodeRenameTarget = { kind: "session" | "room"; id: string; title: string };

/** Renames a session or room from a Project graph node. */
export function ProjectNodeRenameOverlay(props: {
  target: ProjectNodeRenameTarget | null;
  hostId?: string;
  onOpenChange: (open: boolean) => void;
  onRenamed?: () => void;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [name, setName] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  let inputEl: HTMLInputElement | undefined;

  const focusInput = (el = inputEl) => {
    if (!el || !el.isConnected || !props.target) return;
    el.focus();
    el.select();
  };

  createEffect(
    () => props.target,
    (target) => {
      if (!target) return;
      setName(target.title);
      queueMicrotask(() => focusInput());
      if (typeof requestAnimationFrame !== "undefined") requestAnimationFrame(() => focusInput());
    },
  );

  async function submit() {
    const target = props.target;
    if (!target || busy()) return;
    const next = name().trim();
    if (!next) {
      toasts.error(target.kind === "session" ? "Session name is required" : "Room name is required");
      focusInput();
      return;
    }
    if (next === target.title) {
      props.onOpenChange(false);
      return;
    }
    setBusy(true);
    try {
      const api = daemon.apiFor(props.hostId);
      if (target.kind === "session") {
        const updated = await api.renameSession(target.id, next);
        daemon.update((d) => upsertSession(d, updated), props.hostId);
      } else {
        const updated = await api.updateRoom(target.id, { title: next });
        daemon.update((d) => upsertRoom(d, updated), props.hostId);
      }
      props.onRenamed?.();
      props.onOpenChange(false);
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const canSave = () => {
    const target = props.target;
    const next = name().trim();
    return Boolean(target && next && next !== target.title && !busy());
  };

  return (
    <Overlay
      open={props.target !== null}
      onOpenChange={(open) => {
        if (!busy()) props.onOpenChange(open);
      }}
      title={props.target ? `Edit ${props.target.kind} name` : "Edit name"}
      description={props.target ? `The ${props.target.kind} name shown in the graph and lists.` : undefined}
      size="sm"
      footer={
        <>
          <UiButton variant="secondary" size="md" disabled={busy()} onClick={() => props.onOpenChange(false)}>
            Cancel
          </UiButton>
          <UiButton size="md" disabled={!canSave()} onClick={() => void submit()}>
            {busy() ? (
              <>
                <LeashLoader class="h-4 w-4" /> Saving…
              </>
            ) : (
              "Save"
            )}
          </UiButton>
        </>
      }
    >
      <Show when={props.target}>
        {(target) => (
          <form
            data-project-node-rename=""
            class="space-y-1.5 pb-2"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <label class="block text-xs font-medium text-muted-foreground" for={`project-node-name-${target().kind}-${target().id}`}>
              Name
            </label>
            <input
              ref={(el) => {
                inputEl = el;
                queueMicrotask(() => focusInput(el));
                if (typeof requestAnimationFrame !== "undefined") requestAnimationFrame(() => focusInput(el));
              }}
              id={`project-node-name-${target().kind}-${target().id}`}
              data-project-node-rename-input=""
              type="text"
              aria-label="Name"
              maxlength={250}
              value={name()}
              disabled={busy()}
              onInput={(e) => setName(e.currentTarget.value)}
              class={INPUT_CLS}
            />
          </form>
        )}
      </Show>
    </Overlay>
  );
}

export function ReopenConfirmOverlay(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectTitle: string;
  status?: "completed" | "canceled" | string;
  action: string;
  busy?: boolean;
  onConfirm: () => void;
}) {
  return (
    <Overlay
      open={props.open}
      onOpenChange={(open) => {
        if (!props.busy) props.onOpenChange(open);
      }}
      title="Reopen project?"
      size="sm"
      footer={
        <>
          <UiButton variant="secondary" size="md" disabled={props.busy} onClick={() => props.onOpenChange(false)}>
            Cancel
          </UiButton>
          <UiButton size="md" disabled={props.busy} onClick={() => props.onConfirm()}>
            {props.busy ? (
              <>
                <LeashLoader class="h-4 w-4" /> Reopening…
              </>
            ) : (
              "Reopen project"
            )}
          </UiButton>
        </>
      }
    >
      <div data-reopen-confirm="" class="space-y-3 text-xs text-muted-foreground">
        <p>
          <span class="font-semibold text-foreground">{props.projectTitle}</span> is{" "}
          {props.status ?? "completed"}. Reopen it to {props.action}?
        </p>
        <div class="rounded-lg border border-border bg-background p-2.5 text-[11px]">
          Reopening sets the project status back to <Badge variant="info">open</Badge>.
        </div>
      </div>
    </Overlay>
  );
}

/** Shows the detach preview (including affected PRs) and confirms detaching an attached session/room. */
export function ProjectDetachDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  hostId?: string;
  target: { kind: "session" | "room"; id: string; label: string } | null;
  onDetached?: (detail: ProjectDetail) => void;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [loading, setLoading] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [preview, setPreview] = createSignal<ProjectDetachPreview | null>(null);
  let seq = 0;

  createEffect(
    () => ({ open: props.open, target: props.target, projectId: props.projectId, hostId: props.hostId }),
    ({ open, target, projectId, hostId }) => {
      if (!open || !target) return;
      const current = ++seq;
      setLoading(true);
      setError(null);
      setPreview(null);
      const query = target.kind === "session" ? { session_id: target.id } : { room_id: target.id };
      daemon
        .apiFor(hostId)
        .projectDetachPreview(projectId, query)
        .then((result) => {
          if (current === seq) setPreview(result);
        })
        .catch((err) => {
          if (current === seq) {
            // A 400 response still carries can_detach/reason/affected_prs; surface its message.
            const message = errorMessage(err);
            setError(message.replace(/^.*?:\\s*/, "") || "Cannot detach this item.");
          }
        })
        .finally(() => {
          if (current === seq) setLoading(false);
        });
    },
  );

  async function confirm() {
    const target = props.target;
    if (!target || busy()) return;
    setBusy(true);
    try {
      const body = target.kind === "session" ? { session_id: target.id } : { room_id: target.id };
      const detail = await daemon.apiFor(props.hostId).detachProject(props.projectId, body);
      void daemon.refreshProjects(props.hostId);
      props.onDetached?.(detail);
      props.onOpenChange(false);
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Overlay
      open={props.open}
      onOpenChange={(open) => {
        if (!busy()) props.onOpenChange(open);
      }}
      title="Detach from project"
      description={props.target?.label}
      size="md"
      footer={
        <Show
          when={!error() && preview()?.can_detach !== false}
          fallback={
            <UiButton variant="secondary" size="md" onClick={() => props.onOpenChange(false)}>
              Close
            </UiButton>
          }
        >
          <UiButton variant="secondary" size="md" disabled={busy()} onClick={() => props.onOpenChange(false)}>
            Cancel
          </UiButton>
          <button
            type="button"
            data-detach-confirm=""
            disabled={busy() || loading() || !preview()?.can_detach}
            onClick={() => void confirm()}
            class="inline-flex h-8 cursor-pointer touch-manipulation items-center justify-center gap-1.5 rounded-md bg-status-error px-3 text-xs font-medium text-white shadow-xs transition-colors hover:bg-status-error/90 active:bg-status-error/85 disabled:pointer-events-none disabled:opacity-50 pointer-coarse:h-10"
          >
            {busy() ? (
              <>
                <LeashLoader class="h-4 w-4" /> Detaching…
              </>
            ) : (
              "Detach"
            )}
          </button>
        </Show>
      }
    >
      <div data-detach-dialog="" class="space-y-3 pb-2 text-xs">
        <Show when={loading()}>
          <div role="status" class="flex items-center gap-2 text-muted-foreground">
            <LeashLoader class="h-4 w-4" /> Checking linked PRs and artifacts…
          </div>
        </Show>
        <Show when={error()}>
          {(msg) => (
            <div class="rounded-xl border border-status-warning/40 bg-status-waiting/10 p-3 text-status-waiting">
              {msg()}
            </div>
          )}
        </Show>
        <Show when={preview()}>
          {(p) => (
            <Show
              when={p().can_detach}
              fallback={
                <div class="rounded-xl border border-status-error/35 bg-status-error/10 p-3 text-status-error">
                  {p().reason || "This item cannot be detached from the project."}
                </div>
              }
            >
              <p class="leading-relaxed text-muted-foreground">
                <span class="font-semibold text-foreground">{props.target?.label}</span> will be removed from this
                project. The session or room and its watchers continue running — only the project link is removed.
              </p>
              <Show
                when={p().affected_prs.length > 0}
                fallback={
                  <div class="rounded-xl border border-border bg-background p-3 text-muted-foreground">
                    No PRs lose their link to this project.
                  </div>
                }
              >
                <div class="space-y-2">
                  <div class="font-semibold text-foreground">
                    {p().affected_prs.length} PR{p().affected_prs.length === 1 ? "" : "s"} will lose{" "}
                    {p().affected_prs.length === 1 ? "its" : "their"} link to the project:
                  </div>
                  <For each={p().affected_prs} keyed={(pr) => pr.id}>
                    {(pr) => (
                      <div
                        data-detach-affected-pr={pr().id}
                        class="flex items-start justify-between gap-2 rounded-lg border border-border bg-background p-2.5"
                      >
                        <div class="min-w-0">
                          <div class="truncate font-mono text-[10px] text-muted-foreground">
                            {repoGroupFromPrId(pr().id).repo} {repoGroupFromPrId(pr().id).number}
                          </div>
                          <div class="break-words font-medium text-foreground">{pr().title || pr().id}</div>
                        </div>
                        <Badge variant={lifecycleVariant(pr())}>{prLifecycleOf(pr())}</Badge>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
              <Show when={(p().affected_artifacts ?? []).length > 0}>
                <div data-detach-affected-artifacts="" class="space-y-2">
                  <div class="font-semibold text-foreground">
                    {(p().affected_artifacts ?? []).length} artifact
                    {(p().affected_artifacts ?? []).length === 1 ? "" : "s"} will lose{" "}
                    {(p().affected_artifacts ?? []).length === 1 ? "its" : "their"} link to the project:
                  </div>
                  <For each={p().affected_artifacts ?? []} keyed={(artifact) => artifact.id}>
                    {(artifact) => (
                      <div
                        data-detach-affected-artifact={artifact().id}
                        class="flex items-start justify-between gap-2 rounded-lg border border-border bg-background p-2.5"
                      >
                        <div class="flex min-w-0 items-start gap-2">
                          <span class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-secondary text-action">
                            <PhosphorIcon name={artifactKindIcon(artifact().kind)} class="h-4 w-4" />
                          </span>
                          <div class="min-w-0">
                            <div class="break-words font-medium text-foreground">{artifactTitle(artifact())}</div>
                            <div class="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
                              <Badge variant={artifactKindVariant(artifact().kind)}>
                                {artifactKindLabel(artifact().kind)}
                              </Badge>
                              <span class="font-mono" data-artifact-size={artifact().size_bytes}>
                                {formatArtifactSize(artifact().size_bytes)}
                              </span>
                            </div>
                          </div>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </Show>
          )}
        </Show>
      </div>
    </Overlay>
  );
}

/** Attach an existing active session/room from a session or room view to a project. */
export function AttachToProjectOverlay(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId?: string;
  sessionId?: string | null;
  roomId?: string | null;
  onAttached?: (detail: ProjectDetail) => void;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [selected, setSelected] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [reopenFor, setReopenFor] = createSignal<ProjectSummary | null>(null);
  const projects = createMemo(() => daemon.stateFor(props.hostId).projects);

  createEffect(
    () => props.open,
    (open) => {
      if (!open) return;
      setSelected(null);
      setReopenFor(null);
    },
  );

  const chosen = () => projects().find((p) => p.id === selected()) ?? null;

  async function attach(project: ProjectSummary, reopen: boolean) {
    if (busy()) return;
    setBusy(true);
    try {
      const body: ProjectAttachRequest = props.sessionId
        ? { session_id: props.sessionId, reopen_project: reopen || undefined }
        : { room_id: props.roomId, reopen_project: reopen || undefined };
      const detail = await daemon.apiFor(props.hostId).attachProject(project.id, body);
      void daemon.refreshProjects(props.hostId);
      props.onAttached?.(detail);
      setReopenFor(null);
      props.onOpenChange(false);
    } catch (err) {
      if (!reopen && isNotOpen(err)) {
        setReopenFor(project);
        return;
      }
      toasts.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function startAttach() {
    const project = chosen();
    if (!project) return;
    if (project.status !== "open") {
      setReopenFor(project);
      return;
    }
    void attach(project, false);
  }

  return (
    <>
      <Overlay
        open={props.open}
        onOpenChange={(open) => {
          if (!busy()) props.onOpenChange(open);
        }}
        title="Attach to project"
        description={props.roomId ? "Choose a project for this room." : "Choose a project for this session."}
        size="md"
        footer={
          <>
            <UiButton variant="secondary" size="md" disabled={busy()} onClick={() => props.onOpenChange(false)}>
              Cancel
            </UiButton>
            <UiButton size="md" disabled={busy() || !chosen()} onClick={startAttach}>
              {busy() ? (
                <>
                  <LeashLoader class="h-4 w-4" /> Attaching…
                </>
              ) : (
                "Attach"
              )}
            </UiButton>
          </>
        }
      >
        <div data-attach-to-project="" class="space-y-2 pb-2">
          <Show
            when={projects().length > 0}
            fallback={<div class="text-xs text-muted-foreground">Create a project first, then attach this item to it.</div>}
          >
            <For each={projects()} keyed={(p) => p.id}>
              {(project) => {
                const on = () => selected() === project().id;
                return (
                  <button
                    type="button"
                    data-attach-project-option={project().id}
                    aria-pressed={on() ? "true" : "false"}
                    onClick={() => setSelected(project().id)}
                    class={[
                      "flex w-full cursor-pointer touch-manipulation items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors",
                      on() ? "border-action/55 bg-action/10" : "border-border bg-background hover:bg-muted",
                    ].join(" ")}
                  >
                    <div class="min-w-0">
                      <div class="truncate text-xs font-semibold text-foreground">{project().title}</div>
                      <div class="truncate text-[11px] text-muted-foreground">
                        {project().session_count} session{project().session_count === 1 ? "" : "s"} · updated{" "}
                        {formatRelativeTime(project().updated_at)}
                      </div>
                    </div>
                    <Badge variant={projectStatusVariant(project().status)}>{projectStatusLabel(project().status)}</Badge>
                  </button>
                );
              }}
            </For>
          </Show>
        </div>
      </Overlay>
      <Show when={reopenFor()}>
        {(project) => (
          <ReopenConfirmOverlay
            open={reopenFor() !== null}
            onOpenChange={(open) => {
              if (!open && !busy()) setReopenFor(null);
            }}
            projectTitle={project().title}
            status={project().status}
            action={props.roomId ? "attach this room" : "attach this session"}
            busy={busy()}
            onConfirm={() => void attach(project(), true)}
          />
        )}
      </Show>
    </>
  );
}

/** Attach an existing unassociated active session/room from the project detail view. */
export function AttachExistingOverlay(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId?: string;
  detail: ProjectDetail | null;
  onAttached?: (detail: ProjectDetail) => void;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [selected, setSelected] = createSignal<{ kind: "session" | "room"; id: string } | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [reopenOpen, setReopenOpen] = createSignal(false);

  const sessions = createMemo(() =>
    daemon.stateFor(props.hostId).sessions.filter((s) => !s.project_id && !s.archived_at && s.status !== "exited"),
  );
  const rooms = createMemo(() => daemon.stateFor(props.hostId).rooms.filter((r) => !r.project_id && !r.archived_at));

  createEffect(
    () => props.open,
    (open) => {
      if (!open) return;
      setSelected(null);
      setReopenOpen(false);
    },
  );

  async function attach(reopen: boolean) {
    const target = selected();
    const detail = props.detail;
    if (!target || !detail || busy()) return;
    setBusy(true);
    try {
      const body: ProjectAttachRequest =
        target.kind === "session"
          ? { session_id: target.id, reopen_project: reopen || undefined }
          : { room_id: target.id, reopen_project: reopen || undefined };
      const updated = await daemon.apiFor(props.hostId).attachProject(detail.project.id, body);
      void daemon.refreshProjects(props.hostId);
      props.onAttached?.(updated);
      setReopenOpen(false);
      props.onOpenChange(false);
    } catch (err) {
      if (!reopen && isNotOpen(err)) {
        setReopenOpen(true);
        return;
      }
      toasts.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function startAttach() {
    if (!selected() || !props.detail) return;
    if (props.detail.project.status !== "open") {
      setReopenOpen(true);
      return;
    }
    void attach(false);
  }

  const option = (kind: "session" | "room", id: string, title: string, subtitle: string, badge?: string) => {
    const on = () => selected()?.kind === kind && selected()?.id === id;
    return (
      <button
        type="button"
        data-attach-candidate={`${kind}:${id}`}
        aria-pressed={on() ? "true" : "false"}
        onClick={() => setSelected({ kind, id })}
        class={[
          "flex w-full cursor-pointer touch-manipulation items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-left transition-colors",
          on() ? "border-action/55 bg-action/10" : "border-border bg-background hover:bg-muted",
        ].join(" ")}
      >
        <div class="min-w-0">
          <div class="truncate text-xs font-semibold text-foreground">{title}</div>
          <div class="truncate font-mono text-[11px] text-muted-foreground">{subtitle}</div>
        </div>
        <Show when={badge}>{(label) => <Badge variant="secondary">{label()}</Badge>}</Show>
      </button>
    );
  };

  return (
    <>
      <Overlay
        open={props.open}
        onOpenChange={(open) => {
          if (!busy()) props.onOpenChange(open);
        }}
        title="Attach existing"
        description="Pick an unassociated active session or room to attach to this project."
        size="md"
        tall
        footer={
          <>
            <UiButton variant="secondary" size="md" disabled={busy()} onClick={() => props.onOpenChange(false)}>
              Cancel
            </UiButton>
            <UiButton size="md" disabled={!selected() || busy()} onClick={startAttach}>
              {busy() ? (
                <>
                  <LeashLoader class="h-4 w-4" /> Attaching…
                </>
              ) : (
                "Attach"
              )}
            </UiButton>
          </>
        }
      >
        <div data-attach-existing="" class="space-y-4 pb-2">
          <div class="space-y-1.5">
            <div class="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Sessions</div>
            <Show
              when={sessions().length > 0}
              fallback={<div class="text-xs text-muted-foreground">No unassociated active sessions.</div>}
            >
              <div class="space-y-1.5">
                <For each={sessions()} keyed={(s) => s.id}>
                  {(session) =>
                    option(
                      "session",
                      session().id,
                      session().title || folderName(session().cwd),
                      `${session().agent} · ${folderName(session().cwd)}`,
                      session().status,
                    )
                  }
                </For>
              </div>
            </Show>
          </div>
          <div class="space-y-1.5">
            <div class="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Rooms</div>
            <Show
              when={rooms().length > 0}
              fallback={<div class="text-xs text-muted-foreground">No unassociated active rooms.</div>}
            >
              <div class="space-y-1.5">
                <For each={rooms()} keyed={(r) => r.id}>
                  {(room) =>
                    option(
                      "room",
                      room().id,
                      room().title || folderName(room().cwd),
                      `${room().members.length} bot${room().members.length === 1 ? "" : "s"} · ${folderName(room().cwd)}`,
                      "Room",
                    )
                  }
                </For>
              </div>
            </Show>
          </div>
        </div>
      </Overlay>
      <Show when={reopenOpen() && props.detail}>
        {(detail) => (
          <ReopenConfirmOverlay
            open={reopenOpen()}
            onOpenChange={(open) => {
              if (!open && !busy()) setReopenOpen(false);
            }}
            projectTitle={detail().project.title}
            status={detail().project.status}
            action={selected()?.kind === "room" ? "attach this room" : "attach this session"}
            busy={busy()}
            onConfirm={() => void attach(true)}
          />
        )}
      </Show>
    </>
  );
}

export function ProjectPill(props: { projectId: string; hostId?: string; class?: string }) {
  const daemon = useDaemon();
  const nav = useNavigation();
  const hostId = () => props.hostId ?? LOCAL_HOST_ID;
  const project = createMemo(() => daemon.stateFor(hostId()).projects.find((p) => p.id === props.projectId) ?? null);
  return (
    <a
      href={projectHash(props.projectId, hostId())}
      data-project-pill={props.projectId}
      title={project()?.title ?? `Open project ${props.projectId}`}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        nav.open(projectHash(props.projectId, hostId()));
      }}
      class={[
        "inline-flex max-w-full min-h-6 cursor-pointer touch-manipulation items-center gap-1 truncate rounded-md border border-border bg-secondary px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent active:bg-accent",
        props.class ?? "",
      ].join(" ")}
    >
      <PhosphorIcon name="kanban" class="h-3 w-3 shrink-0 text-action" />
      <span class="truncate">{project()?.title ?? props.projectId.slice(0, 12)}</span>
    </a>
  );
}

export function statusBadgeVariant(status: string) {
  return sessionStatusVariant(status);
}
