import type {
  PrListEntry,
  RepoView,
  RoomSummary,
  RoutineItemRow,
  RoutineListEntry,
  SessionSummary,
} from "../../daemon/generated/protocol";
import { folderName } from "../../lib/format";

export type SessionListItem =
  | { kind: "session"; key: string; updatedAt: number; session: SessionSummary }
  | { kind: "room"; key: string; updatedAt: number; room: RoomSummary };

export interface SessionGroup {
  /** The working directory the group's sessions and rooms run in. */
  cwd: string;
  label: string;
  items: SessionListItem[];
}

export interface GroupedSessions {
  groups: SessionGroup[];
  done: SessionSummary[];
}

export interface SessionLinks {
  prs: Map<string, PrListEntry[]>;
  items: Map<string, RoutineItemRow[]>;
}

export function linksBySession(
  prs: PrListEntry[],
  routinesOrItems: Array<RoutineListEntry | RoutineItemRow> = [],
): SessionLinks {
  const prsMap = new Map<string, PrListEntry[]>();
  for (const row of prs) {
    const list = prsMap.get(row.session_id);
    if (list) list.push(row);
    else prsMap.set(row.session_id, [row]);
  }
  const itemsMap = new Map<string, RoutineItemRow[]>();
  const flatItems: RoutineItemRow[] = [];
  for (const entry of routinesOrItems) {
    if ("items" in entry) flatItems.push(...entry.items);
    else flatItems.push(entry);
  }
  for (const item of flatItems) {
    if (!item.session_id || item.dismissed) continue;
    const list = itemsMap.get(item.session_id);
    if (list) list.push(item);
    else itemsMap.set(item.session_id, [item]);
  }
  return { prs: prsMap, items: itemsMap };
}

/** Session ids created and owned by routines; those live in the Routines view, not this rail. */
export function routineSessionIds(routines: RoutineListEntry[] = []): Set<string> {
  const ids = new Set<string>();
  for (const routine of routines) {
    if (routine.session_id) ids.add(routine.session_id);
    for (const run of routine.recent_runs ?? []) {
      if (run.session_id) ids.add(run.session_id);
      for (const id of run.session_ids ?? []) ids.add(id);
    }
  }
  return ids;
}

/** Branch names known for a session: its worktree branch, plus branches of worktrees with its PRs. */
export function sessionBranches(
  session: SessionSummary,
  prs: PrListEntry[],
  repoView: RepoView | null | undefined,
): string[] {
  const branches: string[] = [];
  const add = (branch: string | null | undefined) => {
    if (branch && !branches.includes(branch)) branches.push(branch);
  };
  add(session.worktree_branch);
  const prIds = new Set(prs.map((pr) => pr.id));
  for (const repo of repoView?.repos ?? []) {
    for (const worktree of repo.worktrees) {
      if (!worktree.branch) continue;
      const samePath = Boolean(session.worktree_path && worktree.path === session.worktree_path);
      const linkedPr = worktree.prs.some((id) => prIds.has(id));
      if (samePath || linkedPr) add(worktree.branch);
    }
  }
  return branches;
}

/** Exited, or its work is over: every linked routine item is done and no watched PR is left. */
export function isSessionDone(session: SessionSummary, links: SessionLinks): boolean {
  if (session.status === "exited") return true;
  if ((links.prs.get(session.id) ?? []).length > 0) return false;
  const items = links.items.get(session.id) ?? [];
  return items.length > 0 && items.every((i) => i.status.toLowerCase() === "done");
}

export function sessionMatches(session: SessionSummary, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [session.title, session.cwd, session.agent, session.id, session.worktree_branch ?? ""].some((field) =>
    field.toLowerCase().includes(q),
  );
}

export function roomMatches(room: RoomSummary, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    room.title.toLowerCase().includes(q) ||
    room.cwd.toLowerCase().includes(q) ||
    room.members.some((m) => m.handle.toLowerCase().includes(q) || m.name.toLowerCase().includes(q))
  );
}

/**
 * Active sessions and rooms grouped by working directory, most recent activity first (within
 * and across groups); finished sessions go to `done`.
 */
export function groupSessions(input: {
  sessions: SessionSummary[];
  rooms?: RoomSummary[];
  links: SessionLinks;
  routines?: RoutineListEntry[];
  query?: string;
}): GroupedSessions {
  const query = input.query ?? "";
  const done: SessionSummary[] = [];
  const items: SessionListItem[] = [];
  const routineIds = routineSessionIds(input.routines);
  for (const session of input.sessions) {
    if (routineIds.has(session.id)) continue;
    if (!sessionMatches(session, query)) continue;
    if (isSessionDone(session, input.links)) done.push(session);
    else items.push({ kind: "session", key: `session:${session.id}`, updatedAt: session.updated_at_ms, session });
  }
  for (const room of input.rooms ?? []) {
    if (!roomMatches(room, query)) continue;
    items.push({ kind: "room", key: `room:${room.id}`, updatedAt: room.last_message_ts_ms ?? room.updated_at_ms, room });
  }
  items.sort((a, b) => b.updatedAt - a.updatedAt);

  const byCwd = new Map<string, SessionGroup>();
  for (const item of items) {
    const cwd = (item.kind === "session" ? item.session.cwd : item.room.cwd) || "unknown";
    let group = byCwd.get(cwd);
    if (!group) {
      group = { cwd, label: folderName(cwd), items: [] };
      byCwd.set(cwd, group);
    }
    group.items.push(item);
  }
  done.sort((a, b) => b.updated_at_ms - a.updated_at_ms);
  return { groups: [...byCwd.values()], done };
}

/** The session a wide layout opens when nothing is selected: the most recent active one. */
export function firstSessionId(grouped: GroupedSessions): string | null {
  for (const group of grouped.groups) {
    for (const item of group.items) if (item.kind === "session") return item.session.id;
  }
  return grouped.done[0]?.id ?? null;
}
