import { createSignal, type Accessor } from "solid-js";
import type { RouteSelection } from "../../app/route-selection";
import type { useDaemon } from "../../daemon/context";
import type { ProjectDetail, UpdateProjectRequest } from "../../daemon/generated/protocol";

/** Shared state between the wide top-bar project breadcrumb and the project detail pane. */
export interface ProjectHeaderController {
  detail: Accessor<ProjectDetail | null>;
  setDetail(next: ProjectDetail | null): void;
  applyDetail(updated: ProjectDetail): void;
  update(patch: UpdateProjectRequest): Promise<ProjectDetail>;
  descriptionEditing: Accessor<boolean>;
  setDescriptionEditing(editing: boolean): void;
  beginDescriptionEdit(): void;
  descriptionDraft(projectId: string, saved: string): string;
  setDescriptionDraft(projectId: string, value: string): void;
  clearDescriptionDraft(projectId: string): void;
  resetDescriptionEditing(): void;
}

type DaemonStore = ReturnType<typeof useDaemon>;

export function createProjectHeaderController(
  selection: RouteSelection,
  daemon: DaemonStore,
): ProjectHeaderController {
  const [detail, setDetail] = createSignal<ProjectDetail | null>(null);
  const [descriptionEditing, setDescriptionEditing] = createSignal(false);
  const [drafts, setDrafts] = createSignal<Record<string, string>>({});

  const applyDetail = (updated: ProjectDetail) => {
    if (selection.selected() === updated.project.id) setDetail(updated);
    void daemon.refreshProjects();
  };

  async function update(patch: UpdateProjectRequest): Promise<ProjectDetail> {
    const id = selection.selected() ?? detail()?.project.id;
    if (!id) throw new Error("No project selected");
    const updated = await daemon.api.updateProject(id, patch);
    applyDetail(updated);
    return updated;
  }

  return {
    detail,
    setDetail,
    applyDetail,
    update,
    descriptionEditing,
    setDescriptionEditing,
    beginDescriptionEdit() {
      setDescriptionEditing(true);
    },
    descriptionDraft(projectId, saved) {
      const map = drafts();
      return Object.prototype.hasOwnProperty.call(map, projectId) ? map[projectId]! : saved;
    },
    setDescriptionDraft(projectId, value) {
      setDrafts((prev) => ({ ...prev, [projectId]: value }));
    },
    clearDescriptionDraft(projectId) {
      setDrafts((prev) => {
        if (!Object.prototype.hasOwnProperty.call(prev, projectId)) return prev;
        const next = { ...prev };
        delete next[projectId];
        return next;
      });
    },
    resetDescriptionEditing() {
      setDescriptionEditing(false);
    },
  };
}
