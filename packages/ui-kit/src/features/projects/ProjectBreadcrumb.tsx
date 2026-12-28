import { Menu, MenuContent, MenuGroupLabel, MenuItem, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuTrigger } from "@ui-sdk/solid";
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import type { RouteSelection } from "../../app/route-selection";
import { useToasts } from "../../app/toasts";
import { useShellChrome } from "../../components/chrome";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { useDaemon } from "../../daemon/context";
import type { ProjectStatus, ProjectSummary } from "../../daemon/generated/protocol";
import { errorMessage } from "../../lib/format";
import { projectStatusLabel } from "./grouping";
import type { ProjectHeaderController } from "./projectHeader";

export const MAX_PROJECT_TITLE_CHARS = 250;

export function truncateProjectTitle(title: string, max = MAX_PROJECT_TITLE_CHARS): string {
  const chars = Array.from(title);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : title;
}

const PROJECT_STATUSES: ProjectStatus[] = ["open", "completed", "canceled"];

const STATUS_PILL_CLASSES: Record<ProjectStatus, string> = {
  open: "border-accent-gold/40 bg-accent-gold-soft text-action",
  completed: "border-status-running/30 bg-status-running/15 text-status-running",
  canceled: "border-border bg-muted text-muted-foreground",
};

const MENU_ITEM_CLASS =
  "flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left outline-none data-[highlighted]:bg-accent";

function ProjectOptionsMenu(props: {
  project: ProjectSummary;
  editingTitle: () => boolean;
  editingDescription: () => boolean;
  onEditTitle: () => void;
  onEditDescription: () => void;
  onChangeStatus: (status: ProjectStatus) => void;
  onClosed: () => void;
}) {
  return (
    <Menu
      onOpenChangeComplete={(open) => {
        if (!open && props.editingTitle()) props.onClosed();
      }}
    >
      <MenuTrigger
        data-project-menu-trigger=""
        data-breadcrumb-menu-trigger=""
        aria-label="Project options"
        title="Project options"
        class="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
      >
        <PhosphorIcon name="dots-three" class="h-4 w-4" />
      </MenuTrigger>
      <MenuContent
        side="bottom"
        align="start"
        sideOffset={6}
        finalFocus={props.editingTitle() || props.editingDescription() ? "none" : "trigger"}
        class="z-50 min-w-40 overflow-hidden rounded-lg border border-border bg-popover p-1 text-xs text-foreground shadow-xl outline-none"
      >
        <MenuItem
          value="edit-title"
          data-project-menu-edit-title=""
          onSelect={() => props.onEditTitle()}
          class={MENU_ITEM_CLASS}
        >
          <PhosphorIcon name="pencil-simple" class="h-3.5 w-3.5 text-muted-foreground" />
          <span>Edit title</span>
        </MenuItem>
        <MenuItem
          value="edit-description"
          data-project-menu-edit-description=""
          onSelect={() => props.onEditDescription()}
          class={MENU_ITEM_CLASS}
        >
          <PhosphorIcon name="pencil-simple" class="h-3.5 w-3.5 text-muted-foreground" />
          <span>Edit description</span>
        </MenuItem>
        <MenuSeparator class="my-1 h-px bg-border" />
        <MenuRadioGroup
          name={`project-menu-status-${props.project.id}`}
          value={props.project.status}
          onValueChange={(value) => props.onChangeStatus(value as ProjectStatus)}
        >
          <MenuGroupLabel class="px-2.5 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            Status
          </MenuGroupLabel>
          <For each={PROJECT_STATUSES}>
            {(status) => (
              <MenuRadioItem
                value={status}
                closeOnSelect={true}
                data-project-menu-status={status}
                class={MENU_ITEM_CLASS}
              >
                <span class="flex-1">{projectStatusLabel(status)}</span>
                <Show when={props.project.status === status}>
                  <PhosphorIcon name="check" class="h-3.5 w-3.5 text-action" />
                </Show>
              </MenuRadioItem>
            )}
          </For>
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
  );
}

function ProjectStatusPill(props: {
  project: ProjectSummary;
  busy: boolean;
  onChange: (status: ProjectStatus) => void;
}) {
  return (
    <Menu>
      <MenuTrigger
        data-project-status-pill=""
        aria-label={`Project status: ${projectStatusLabel(props.project.status)}`}
        title="Change project status"
        disabled={props.busy}
        class={[
          "inline-flex h-5 shrink-0 cursor-pointer touch-manipulation items-center gap-1 rounded-md border px-1.5 text-[11px] font-medium leading-none outline-none transition-opacity focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:opacity-60",
          STATUS_PILL_CLASSES[props.project.status],
        ].join(" ")}
      >
        <span>{projectStatusLabel(props.project.status)}</span>
        <PhosphorIcon name="caret-down" class="h-2.5 w-2.5 opacity-70" />
      </MenuTrigger>
      <MenuContent
        side="bottom"
        align="start"
        sideOffset={4}
        class="z-50 min-w-36 overflow-hidden rounded-lg border border-border bg-popover p-1 text-xs text-foreground shadow-xl outline-none"
      >
        <MenuRadioGroup
          name={`project-pill-status-${props.project.id}`}
          value={props.project.status}
          onValueChange={(value) => props.onChange(value as ProjectStatus)}
        >
          <For each={PROJECT_STATUSES}>
            {(status) => (
              <MenuRadioItem
                value={status}
                closeOnSelect={true}
                data-project-status-option={status}
                class={MENU_ITEM_CLASS}
              >
                <span class="flex-1">{projectStatusLabel(status)}</span>
                <Show when={props.project.status === status}>
                  <PhosphorIcon name="check" class="h-3.5 w-3.5 text-action" />
                </Show>
              </MenuRadioItem>
            )}
          </For>
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
  );
}

/** Editable project breadcrumb, shown in the wide top bar and in the narrow detail header. */
export function ProjectBreadcrumb(props: {
  selection: RouteSelection;
  controller: ProjectHeaderController;
  compact?: boolean;
  class?: string;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const chrome = useShellChrome();

  const [editingTitle, setEditingTitle] = createSignal(false);
  const [titleDraft, setTitleDraft] = createSignal("");
  const [savingTitle, setSavingTitle] = createSignal(false);
  const [statusBusy, setStatusBusy] = createSignal(false);
  const [titleInputEl, setTitleInputEl] = createSignal<HTMLInputElement | null>(null);

  let suppressBlur = false;
  let suppressBlurUntil = 0;

  const project = createMemo<ProjectSummary | null>(() => {
    const id = props.selection.selected();
    if (!id) return null;
    const hostId = props.selection.selectedHost();
    const detail = props.controller.detail();
    if (detail?.project.id === id && props.controller.detailHost() === hostId) return detail.project;
    return daemon.stateFor(hostId).projects.find((p) => p.id === id) ?? null;
  });

  createEffect(
    () => project()?.id,
    () => {
      suppressBlur = false;
      suppressBlurUntil = 0;
      setEditingTitle(false);
    },
  );

  function focusAndSelectTitle(el = titleInputEl()) {
    if (!el || !editingTitle()) return;
    el.focus();
    el.select();
  }

  createEffect(
    () => (editingTitle() ? titleInputEl() : null),
    (el) => {
      if (!el) return;
      focusAndSelectTitle(el);
      queueMicrotask(() => focusAndSelectTitle(el));
      if (typeof requestAnimationFrame !== "undefined") {
        requestAnimationFrame(() => focusAndSelectTitle(el));
      }
    },
  );

  function startEditingTitle(fromMenu = false) {
    const current = project();
    if (!current || savingTitle()) return;
    suppressBlur = false;
    setTitleDraft(current.title);
    if (fromMenu) suppressBlurUntil = performance.now() + 250;
    setEditingTitle(true);
  }

  function cancelTitleEdit() {
    suppressBlur = true;
    suppressBlurUntil = 0;
    setEditingTitle(false);
  }

  async function commitTitleEdit() {
    if (!editingTitle() || savingTitle() || suppressBlur) return;
    const next = titleDraft().trim();
    const current = project()?.title ?? "";
    if (!next) {
      if (current) toasts.error("Project title is required");
      setEditingTitle(false);
      return;
    }
    setEditingTitle(false);
    if (next === current) return;
    setSavingTitle(true);
    try {
      await props.controller.update({ title: next });
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setSavingTitle(false);
    }
  }

  async function changeStatus(next: ProjectStatus) {
    const current = project();
    if (!current || statusBusy() || next === current.status) return;
    setStatusBusy(true);
    try {
      await props.controller.update({ status: next });
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setStatusBusy(false);
    }
  }

  return (
    <Show
      when={project()}
      fallback={
        <nav
          aria-label="Breadcrumb"
          data-header-breadcrumb="projects"
          class={["flex min-w-0 flex-1 items-center gap-1.5 text-xs", props.class ?? ""].join(" ")}
        >
          <span data-breadcrumb-root="projects" class="truncate font-medium text-foreground">
            Projects
          </span>
        </nav>
      }
    >
      {(p) => (
        <nav
          aria-label="Breadcrumb"
          data-header-breadcrumb="project"
          data-project-breadcrumb=""
          class={["flex min-w-0 flex-1 items-center gap-1.5 text-xs", props.class ?? ""].join(" ")}
        >
          <Show when={!props.compact}>
            <button
              type="button"
              data-breadcrumb-root="projects"
              onClick={() => chrome?.setListRailCollapsed("projects", false)}
              class="shrink-0 cursor-pointer rounded px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              Projects
            </button>
            <PhosphorIcon name="caret-right" class="h-3 w-3 shrink-0 text-muted-foreground/70" />
          </Show>
          <PhosphorIcon name="kanban" class="h-4 w-4 shrink-0 text-action" />
          <Show
            when={editingTitle()}
            fallback={
              <span
                data-breadcrumb-project-name=""
                data-project-title=""
                title={p().title}
                onDblClick={() => startEditingTitle(false)}
                class="min-w-0 cursor-text truncate font-medium text-foreground select-none"
              >
                {truncateProjectTitle(p().title)}
              </span>
            }
          >
            <span class="inline-grid min-w-0 max-w-full items-center">
              <span aria-hidden="true" class="invisible col-start-1 row-start-1 overflow-hidden whitespace-pre font-medium">
                {titleDraft() || " "}
              </span>
              <input
                ref={setTitleInputEl}
                type="text"
                data-project-title-input=""
                aria-label="Project title"
                maxlength={MAX_PROJECT_TITLE_CHARS}
                value={titleDraft()}
                disabled={savingTitle()}
                onInput={(e) => setTitleDraft(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void commitTitleEdit();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    cancelTitleEdit();
                  }
                }}
                onBlur={() => {
                  if (suppressBlur || performance.now() < suppressBlurUntil) return;
                  void commitTitleEdit();
                }}
                class="col-start-1 row-start-1 m-0 w-full min-w-[2ch] appearance-none border-0 bg-transparent p-0 text-xs font-medium text-foreground shadow-none outline-none focus:outline-none focus:ring-0"
              />
            </span>
          </Show>
          <ProjectStatusPill project={p()} busy={statusBusy()} onChange={(status) => void changeStatus(status)} />
          <ProjectOptionsMenu
            project={p()}
            editingTitle={editingTitle}
            editingDescription={() => props.controller.descriptionEditing()}
            onEditTitle={() => startEditingTitle(true)}
            onEditDescription={() => props.controller.beginDescriptionEdit()}
            onChangeStatus={(status) => void changeStatus(status)}
            onClosed={() => focusAndSelectTitle()}
          />
        </nav>
      )}
    </Show>
  );
}
