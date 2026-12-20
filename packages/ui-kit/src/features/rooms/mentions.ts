import type { RoomMemberSummary } from "../../daemon/generated/protocol";

export interface MentionSuggestion {
  handle: string;
  name: string;
  avatar: string;
  color: string;
  role: string;
  isAll?: boolean;
}

/** `@all` only makes sense with more than one bot; a lone bot already gets every message. */
export function mentionSuggestions(members: RoomMemberSummary[], query: string | null): MentionSuggestion[] {
  if (query === null) return [];
  const q = query.toLowerCase();
  const list: MentionSuggestion[] = members
    .filter((m) => !q || m.handle.toLowerCase().includes(q) || m.name.toLowerCase().includes(q))
    .map((m) => ({ handle: m.handle, name: m.name, avatar: m.avatar, color: m.color, role: m.role }));
  if (members.length > 1 && (!q || "all".startsWith(q))) {
    list.push({
      handle: "all",
      name: "All bots",
      avatar: "📣",
      color: "emerald",
      role: `Queue all ${members.length} bots in serial order`,
      isAll: true,
    });
  }
  return list;
}

// Mirrors `parse_mentions` in crates/daemon/src/rooms.rs: code spans don't count, an `@` after a
// word character is an email, invisible zero-width chars are ignored, and a handle is at most 24 chars.
const CODE = /```[\s\S]*?```|`[^`\n]*`/g;
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;
const MENTION =
  /(^|[^a-zA-Z0-9_.])@[\u200B-\u200D\u2060\uFEFF]*([a-zA-Z](?:[\u200B-\u200D\u2060\uFEFF]*[a-zA-Z0-9_-]){0,23})/g;

/**
 * The handles a message addresses: its @mentions of room members (`@all` for every member),
 * plus `extra` (the bot a reply goes to). Unknown handles are dropped, order is kept.
 */
export function roomTargetHandles(text: string, members: Pick<RoomMemberSummary, "handle">[], extra: string[] = []): string[] {
  const valid = new Set(members.map((m) => m.handle.toLowerCase()));
  const out: string[] = [];
  const add = (raw: string) => {
    const h = raw.trim().replace(/^@+/, "").toLowerCase();
    if (valid.has(h) && !out.includes(h)) out.push(h);
  };
  const cleaned = text.replace(CODE, " ");
  let all = false;
  for (const match of cleaned.matchAll(MENTION)) {
    const handle = match[2]!.replace(ZERO_WIDTH, "").replace(/[-_]+$/, "").toLowerCase();
    if (handle === "all" || handle === "everyone") all = true;
    else add(handle);
  }
  if (all) for (const m of members) add(m.handle);
  for (const h of extra) add(h);
  return out;
}
