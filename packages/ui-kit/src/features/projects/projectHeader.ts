import { createSignal, type Accessor } from "solid-js";
import type { RouteSelection } from "../../app/route-selection";
import type { useDaemon } from "../../daemon/context";
import type { ProjectDetail, UpdateProjectRequest } from "../../daemon/generated/protocol";

/** Shared state between the wide top-bar project breadcrumb and the project detail pane. */
export interface ProjectHeaderController {
  detail: Accessor<ProjectDetail | null>;
  detailHost: Accessor<string>;
  setDetail(next: ProjectDetail | null, hostId?: string): void;
  applyDetail(updated: ProjectDetail, hostId?: string): void;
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
  const [detail, setDetailSignal] = createSignal<ProjectDetail | null>(null);
  const [detailHost, setDetailHost] = createSignal<string>("local");
  const [descriptionEditing, setDescriptionEditing] = createSignal(false);
  const [drafts, setDrafts] = createSignal<Record<string, string>>({});

  const setDetail = (next: ProjectDetail | null, hostId?: string) => {
    setDetailSignal(next);
    if (hostId !== undefined) setDetailHost(hostId);
  };

  const applyDetail = (updated: ProjectDetail, hostId?: string) => {
    const targetHost = hostId ?? selection.selectedHost();
    if (selection.selected() === updated.project.id && selection.selectedHost() === targetHost) {
      setDetail(updated, targetHost);
    }
    void daemon.refreshProjects(targetHost);
  };

  async function update(patch: UpdateProjectRequest): Promise<ProjectDetail> {
    const id = selection.selected() ?? detail()?.project.id;
    const hostId = selection.selected() ? selection.selectedHost() : detailHost();
    if (!id) throw new Error("No project selected");
    const updated = await daemon.apiFor(hostId).updateProject(id, patch);
    applyDetail(updated, hostId);
    return updated;
  }

  return {
    detail,
    detailHost,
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
