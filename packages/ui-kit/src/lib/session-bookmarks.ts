/** Device-local read positions for chats, keyed by `${hostId}:${sessionId}` -> timeline cursor. */
export const SESSION_BOOKMARKS_STORAGE_KEY = "leash_session_bookmarks";

export function sessionBookmarkKey(hostId: string, sessionId: string): string {
  return `${hostId}:${sessionId}`;
}

function readAll(): Record<string, string> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(SESSION_BOOKMARKS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string" && value.length > 0) out[key] = value;
    }
    return out;
  } catch {
    // localStorage can be unavailable or hold corrupt data in restricted contexts.
    return {};
  }
}

function writeAll(map: Record<string, string>): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (Object.keys(map).length === 0) localStorage.removeItem(SESSION_BOOKMARKS_STORAGE_KEY);
    else localStorage.setItem(SESSION_BOOKMARKS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore quota/security errors; bookmarks are best-effort.
  }
}

export function readSessionBookmark(hostId: string, sessionId: string): string | null {
  if (!hostId || !sessionId) return null;
  return readAll()[sessionBookmarkKey(hostId, sessionId)] ?? null;
}

export function writeSessionBookmark(hostId: string, sessionId: string, cursor: string): void {
  if (!hostId || !sessionId || !cursor) return;
  const map = readAll();
  const key = sessionBookmarkKey(hostId, sessionId);
  if (map[key] === cursor) return;
  map[key] = cursor;
  writeAll(map);
}

export function clearSessionBookmark(hostId: string, sessionId: string): void {
  if (!hostId || !sessionId) return;
  const map = readAll();
  const key = sessionBookmarkKey(hostId, sessionId);
  if (!(key in map)) return;
  delete map[key];
  writeAll(map);
}
