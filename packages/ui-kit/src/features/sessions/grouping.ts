import type { PrListEntry, RoomSummary, SessionSummary, TicketRow } from "../../daemon/generated/protocol";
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
  tickets: Map<string, TicketRow[]>;
}

export function linksBySession(prs: PrListEntry[], tickets: TicketRow[]): SessionLinks {
  const byId = <T extends { session_id: string }>(rows: T[]) => {
    const map = new Map<string, T[]>();
    for (const row of rows) {
      const list = map.get(row.session_id);
      if (list) list.push(row);
      else map.set(row.session_id, [row]);
    }
    return map;
  };
  return { prs: byId(prs), tickets: byId(tickets) };
}

/** Exited, or its work is over: every linked ticket is done and no watched PR is left. */
export function isSessionDone(session: SessionSummary, links: SessionLinks): boolean {
  if (session.status === "exited") return true;
  if ((links.prs.get(session.id) ?? []).length > 0) return false;
  const tickets = links.tickets.get(session.id) ?? [];
  return tickets.length > 0 && tickets.every((t) => t.last_status.toLowerCase() === "done");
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
  query?: string;
}): GroupedSessions {
  const query = input.query ?? "";
  const done: SessionSummary[] = [];
  const items: SessionListItem[] = [];
  for (const session of input.sessions) {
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
