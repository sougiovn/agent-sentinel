import type {
  ProjectAttentionItem,
  ProjectDetail,
  ProjectPrNode,
  ProjectRepoSummary,
  ProjectRoomNode,
  ProjectSessionNode,
  ProjectStatus,
  ProjectSummary,
} from "../../daemon/generated/protocol";
import type { BadgeVariant } from "../../lib/format";
import { folderName } from "../../lib/format";

export type ProjectNodeKind = "project" | "session" | "room" | "pr" | "repo";

export interface ProjectNodeRef {
  kind: ProjectNodeKind;
  id: string;
}

export function projectNodeKey(kind: ProjectNodeKind, id: string): string {
  return `${kind}:${id}`;
}

export function parseProjectNodeKey(key: string): ProjectNodeRef | null {
  const at = key.indexOf(":");
  if (at <= 0) return null;
  const kind = key.slice(0, at) as ProjectNodeKind;
  if (!["project", "session", "room", "pr", "repo"].includes(kind)) return null;
  return { kind, id: key.slice(at + 1) };
}

export function projectStatusLabel(status: ProjectStatus): string {
  switch (status) {
    case "open":
      return "Open";
    case "completed":
      return "Completed";
    case "canceled":
      return "Canceled";
  }
}

export function projectStatusVariant(status: ProjectStatus): BadgeVariant {
  switch (status) {
    case "open":
      return "info";
    case "completed":
      return "success";
    case "canceled":
      return "secondary";
  }
}

export function attentionKindLabel(kind: ProjectAttentionItem["kind"]): string {
  switch (kind) {
    case "approval":
      return "Approval";
    case "elicitation":
      return "Question";
    case "human_comment":
      return "Human comment";
  }
}

export function attentionKindVariant(kind: ProjectAttentionItem["kind"]): BadgeVariant {
  switch (kind) {
    case "approval":
      return "warning";
    case "elicitation":
      return "info";
    case "human_comment":
      return "default";
  }
}

export function filterProjectsByStatus(projects: ProjectSummary[], status: ProjectStatus): ProjectSummary[] {
  return projects.filter((p) => p.status === status);
}

export function projectSessionTitle(node: ProjectSessionNode): string {
  return node.title?.trim() || folderName(node.cwd);
}

export function projectRoomTitle(node: ProjectRoomNode): string {
  return node.name?.trim() || folderName(node.cwd);
}

/** Repos linked to a session node (by explicit repo key or membership). */
export function reposForSession(detail: ProjectDetail, session: ProjectSessionNode): ProjectRepoSummary[] {
  const keys = new Set(session.repo_keys);
  return detail.repos.filter((r) => keys.has(r.repo_key) || r.session_ids.includes(session.session_id));
}

/** Repos linked to a room node (by explicit repo key or membership). */
export function reposForRoom(detail: ProjectDetail, room: ProjectRoomNode): ProjectRepoSummary[] {
  const keys = new Set(room.repo_keys);
  return detail.repos.filter((r) => keys.has(r.repo_key) || r.room_ids.includes(room.room_id));
}

export function prsForSession(detail: ProjectDetail, sessionId: string): ProjectPrNode[] {
  return detail.prs.filter((node) => node.session_ids.includes(sessionId));
}

export function prsForRepo(prs: ProjectPrNode[], repoKey: string): ProjectPrNode[] {
  return prs.filter((node) => node.repo_key === repoKey);
}

/**
 * ProjectDetail does not expose a room's member session ids, so attribute PR links whose
 * `session_ids` only reference sessions outside the project's direct session list to rooms
 * sharing that PR's repository.
 */
export function prsForRoom(detail: ProjectDetail, room: ProjectRoomNode): ProjectPrNode[] {
  const direct = new Set(detail.sessions.map((s) => s.session_id));
  const keys = new Set(room.repo_keys);
  return detail.prs.filter(
    (node) => node.session_ids.some((id) => !direct.has(id)) && (keys.size === 0 || keys.has(node.repo_key)),
  );
}

export interface GraphNode {
  key: string;
  kind: ProjectNodeKind;
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface GraphEdge {
  from: string;
  to: string;
}

export interface GraphColumn {
  key: string;
  label: string;
  x: number;
}

export interface GraphLayout {
  width: number;
  height: number;
  nodeWidth: number;
  nodeHeight: number;
  columns: GraphColumn[];
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export const GRAPH_NODE_WIDTH = 214;
export const GRAPH_NODE_HEIGHT = 56;
const COL_GAP = 72;
const ROW_GAP = 16;
const MARGIN_X = 24;
const TOP = 42;
const BOTTOM = 24;

export function buildGraphLayout(detail: ProjectDetail): GraphLayout {
  const colX = [0, 1, 2, 3].map((i) => MARGIN_X + i * (GRAPH_NODE_WIDTH + COL_GAP));
  const columns: GraphColumn[] = [
    { key: "project", label: "Project", x: colX[0]! },
    { key: "work", label: "Sessions & Rooms", x: colX[1]! },
    { key: "repo", label: "Repos", x: colX[2]! },
    { key: "pr", label: "PRs", x: colX[3]! },
  ];

  const workNodes: GraphNode[] = [
    ...detail.sessions.map((s) => ({
      key: projectNodeKey("session", s.session_id),
      kind: "session" as const,
      id: s.session_id,
      x: colX[1]!,
      y: 0,
      width: GRAPH_NODE_WIDTH,
      height: GRAPH_NODE_HEIGHT,
    })),
    ...detail.rooms.map((r) => ({
      key: projectNodeKey("room", r.room_id),
      kind: "room" as const,
      id: r.room_id,
      x: colX[1]!,
      y: 0,
      width: GRAPH_NODE_WIDTH,
      height: GRAPH_NODE_HEIGHT,
    })),
  ];
  const prNodes: GraphNode[] = detail.prs.map((node) => ({
    key: projectNodeKey("pr", node.pr.id),
    kind: "pr",
    id: node.pr.id,
    x: colX[3]!,
    y: 0,
    width: GRAPH_NODE_WIDTH,
    height: GRAPH_NODE_HEIGHT,
  }));
  const repoNodes: GraphNode[] = detail.repos.map((repo) => ({
    key: projectNodeKey("repo", repo.repo_key),
    kind: "repo",
    id: repo.repo_key,
    x: colX[2]!,
    y: 0,
    width: GRAPH_NODE_WIDTH,
    height: GRAPH_NODE_HEIGHT,
  }));

  const counts = [1, workNodes.length, repoNodes.length, prNodes.length];
  const maxCount = Math.max(1, ...counts);
  const contentHeight = maxCount * GRAPH_NODE_HEIGHT + (maxCount - 1) * ROW_GAP;
  const height = Math.max(220, TOP + contentHeight + BOTTOM);

  const position = (list: GraphNode[]) => {
    const total = list.length * GRAPH_NODE_HEIGHT + Math.max(0, list.length - 1) * ROW_GAP;
    const start = TOP + Math.max(0, (contentHeight - total) / 2);
    list.forEach((node, index) => {
      node.y = start + index * (GRAPH_NODE_HEIGHT + ROW_GAP);
    });
  };

  const projectNode: GraphNode = {
    key: projectNodeKey("project", detail.project.id),
    kind: "project",
    id: detail.project.id,
    x: colX[0]!,
    y: 0,
    width: GRAPH_NODE_WIDTH,
    height: GRAPH_NODE_HEIGHT,
  };
  position([projectNode]);
  position(workNodes);
  position(repoNodes);
  position(prNodes);

  const nodes = [projectNode, ...workNodes, ...repoNodes, ...prNodes];
  const edges: GraphEdge[] = [];
  const seen = new Set<string>();
  const addEdge = (from: string, to: string) => {
    const key = `${from}->${to}`;
    if (seen.has(key) || from === to) return;
    seen.add(key);
    edges.push({ from, to });
  };

  const venueKeys = new Set(workNodes.map((n) => n.key));
  for (const w of workNodes) addEdge(projectNode.key, w.key);

  const prKeyById = new Map(prNodes.map((n) => [n.id, n.key]));
  const repoKeyById = new Map(repoNodes.map((n) => [n.id, n.key]));

  for (const session of detail.sessions) {
    const from = projectNodeKey("session", session.session_id);
    if (!venueKeys.has(from)) continue;
    for (const pr of prsForSession(detail, session.session_id)) {
      const to = prKeyById.get(pr.pr.id);
      if (to) addEdge(from, to);
    }
    for (const repo of reposForSession(detail, session)) {
      const to = repoKeyById.get(repo.repo_key);
      if (to) addEdge(from, to);
    }
  }
  for (const room of detail.rooms) {
    const from = projectNodeKey("room", room.room_id);
    if (!venueKeys.has(from)) continue;
    for (const pr of prsForRoom(detail, room)) {
      const to = prKeyById.get(pr.pr.id);
      if (to) addEdge(from, to);
    }
    for (const repo of reposForRoom(detail, room)) {
      const to = repoKeyById.get(repo.repo_key);
      if (to) addEdge(from, to);
    }
  }
  for (const pr of detail.prs) {
    const from = prKeyById.get(pr.pr.id);
    if (!from) continue;
    const to = repoKeyById.get(pr.repo_key);
    if (to) addEdge(from, to);
  }

  const width = MARGIN_X * 2 + 4 * GRAPH_NODE_WIDTH + 3 * COL_GAP;
  return {
    width,
    height,
    nodeWidth: GRAPH_NODE_WIDTH,
    nodeHeight: GRAPH_NODE_HEIGHT,
    columns,
    nodes,
    edges,
  };
}
