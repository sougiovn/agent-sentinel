import type { ListArtifactsQuery } from "../../daemon/endpoints";
import type { ArtifactKind, ArtifactSummary } from "../../daemon/generated/protocol";

export type ArtifactKindFilter = "all" | ArtifactKind;

export interface ArtifactFilterParams {
  query?: string;
  kind?: ArtifactKindFilter;
  /** `project:<id>`, `room:<id>` or `session:<id>`; empty/undefined means all contexts. */
  context?: string | null;
}

export function isArtifactFilterActive(filters: ArtifactFilterParams = {}): boolean {
  return (
    Boolean((filters.query ?? "").trim()) ||
    (filters.kind ?? "all") !== "all" ||
    Boolean((filters.context ?? "").trim())
  );
}

/** Server-side `/api/artifacts` query mirroring the view's search, kind and context filters. */
export function artifactListQuery(filters: ArtifactFilterParams = {}): ListArtifactsQuery {
  const query: ListArtifactsQuery = { limit: 500 };
  const q = (filters.query ?? "").trim();
  if (q) query.q = q;
  const kind = filters.kind ?? "all";
  if (kind !== "all") query.kind = kind;
  const context = (filters.context ?? "").trim();
  const at = context.indexOf(":");
  if (at > 0) {
    const type = context.slice(0, at);
    const id = context.slice(at + 1);
    if (id) {
      if (type === "project") query.project_id = id;
      else if (type === "session") query.session_id = id;
      else if (type === "room") query.room_id = id;
    }
  }
  return query;
}

export interface ArtifactContextLookups {
  /** Session id → direct project id (`SessionSummary.project_id`). */
  sessionProject?: ReadonlyMap<string, string>;
  /** Room id → project id (`RoomSummary.project_id`). */
  roomProject?: ReadonlyMap<string, string>;
  /** Room-member session id → its room's project id. */
  memberSessionProject?: ReadonlyMap<string, string>;
}

export interface ArtifactFilters extends ArtifactFilterParams {
  lookups?: ArtifactContextLookups;
}

/** Text search mirrors the daemon: title, agent, session/room titles, filename, id and kind. */
export function filterArtifacts(artifacts: ArtifactSummary[], filters: ArtifactFilters = {}): ArtifactSummary[] {
  const q = (filters.query ?? "").trim().toLowerCase();
  const kind = filters.kind ?? "all";
  const context = (filters.context ?? "").trim();
  let contextType = "";
  let contextId = "";
  if (context) {
    const at = context.indexOf(":");
    if (at > 0) {
      contextType = context.slice(0, at);
      contextId = context.slice(at + 1);
    }
  }
  const lookups = filters.lookups;
  return artifacts.filter((a) => {
    if (kind !== "all" && a.kind !== kind) return false;
    if (contextType && contextId) {
      if (contextType === "session") {
        if (a.session_id !== contextId) return false;
      } else if (contextType === "room") {
        if (a.room_id !== contextId) return false;
      } else if (contextType === "project") {
        const direct = a.project_id === contextId;
        const viaSession =
          Boolean(a.session_id) &&
          (lookups?.sessionProject?.get(a.session_id!) === contextId ||
            lookups?.memberSessionProject?.get(a.session_id!) === contextId);
        const viaRoom = Boolean(a.room_id) && lookups?.roomProject?.get(a.room_id!) === contextId;
        if (!direct && !viaSession && !viaRoom) return false;
      }
    }
    if (!q) return true;
    const hay = [
      a.title,
      a.agent,
      a.kind,
      a.mime_type,
      a.id,
      a.original_filename ?? "",
      a.session_title ?? "",
      a.room_title ?? "",
      a.external_session_id ?? "",
    ]
      .join("\n")
      .toLowerCase();
    return hay.includes(q);
  });
}

export function buildArtifactContextLookups(state: {
  sessions: Array<{ id: string; project_id?: string | null }>;
  rooms: Array<{
    id: string;
    project_id?: string | null;
    members: Array<{ session_id: string }>;
  }>;
}): ArtifactContextLookups {
  const sessionProject = new Map<string, string>();
  const roomProject = new Map<string, string>();
  const memberSessionProject = new Map<string, string>();
  for (const s of state.sessions) if (s.project_id) sessionProject.set(s.id, s.project_id);
  for (const r of state.rooms) {
    if (!r.project_id) continue;
    roomProject.set(r.id, r.project_id);
    for (const m of r.members) memberSessionProject.set(m.session_id, r.project_id);
  }
  return { sessionProject, roomProject, memberSessionProject };
}
