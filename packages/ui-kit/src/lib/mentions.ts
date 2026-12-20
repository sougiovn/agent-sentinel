export interface ActiveMentionToken {
  /** Start index of the `@` character in the draft text. */
  start: number;
  /** End index (cursor position) of the partial handle. */
  end: number;
  /** Lowercased query after `@`. */
  query: string;
}

/**
 * Detects an active `@handle` token immediately before `cursorPos` so the room composer
 * can pop up an `@` autocomplete menu.
 */
export function findActiveMentionToken(text: string, cursorPos: number): ActiveMentionToken | null {
  const pos = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, pos);
  const atIdx = before.lastIndexOf("@");
  if (atIdx < 0) return null;

  // Ignore email addresses / mid-word `@`
  if (atIdx > 0 && /[a-zA-Z0-9_.]/.test(before[atIdx - 1]!)) {
    return null;
  }

  const fragment = before.slice(atIdx + 1);
  if (/\s/.test(fragment)) return null;
  if (fragment.length > 24) return null;
  if (fragment.length > 0 && !/^[a-zA-Z0-9_-]+$/.test(fragment)) return null;

  return {
    start: atIdx,
    end: pos,
    query: fragment.toLowerCase(),
  };
}

/**
 * Replaces the active `@query` token at `[token.start, token.end]` with `@handle `.
 */
export function applyMentionAutocomplete(
  text: string,
  token: ActiveMentionToken,
  handle: string,
): { text: string; cursorPos: number } {
  const prefix = text.slice(0, token.start);
  const suffix = text.slice(token.end);
  const insertion = `@${handle} `;
  const nextText = `${prefix}${insertion}${suffix.startsWith(" ") ? suffix.slice(1) : suffix}`;
  return {
    text: nextText,
    cursorPos: prefix.length + insertion.length,
  };
}

const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;

/**
 * Prepends `@handle ` to a draft if that handle is not already mentioned in the text
 * (used by swipe-to-reply auto-tagging).
 */
export function ensureMentionPrefix(text: string, handle: string): string {
  const clean = handle.trim().replace(/^@+/, "").toLowerCase();
  if (!clean) return text;
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const alreadyPresent = new RegExp(
    `(^|[^a-zA-Z0-9_.])@[\\u200B-\\u200D\\u2060\\uFEFF]*${escaped}(?![a-zA-Z0-9_-])`,
    "i",
  ).test(text);
  if (alreadyPresent) return text;
  const trimmedStart = text.replace(/^\s+/, "");
  return trimmedStart.length > 0 ? `@${clean} ${trimmedStart}` : `@${clean} `;
}

export interface MentionTextPart {
  text: string;
  /** Lowercased handle when this part is a known mention. */
  handle?: string;
}

// Mirrors `parse_mentions` in crates/daemon/src/rooms.rs: code spans don't count, an `@` after a
// word character is an email, invisible zero-width chars are ignored, and a handle is at most 24 chars.
const MENTION_TEXT =
  /(^|[^a-zA-Z0-9_.])@([\u200B-\u200D\u2060\uFEFF]*[a-zA-Z](?:[\u200B-\u200D\u2060\uFEFF]*[a-zA-Z0-9_-]){0,23})/g;

/**
 * Splits plain text into plain runs and known `@handle` mentions (case-insensitive).
 * Emails and unknown handles stay untouched; markdown code tokens are handled separately.
 */
export function splitMentionText(text: string, handles: Iterable<string>): MentionTextPart[] {
  const valid = new Set<string>();
  for (const handle of handles) {
    const clean = handle.trim().replace(/^@+/, "").toLowerCase();
    if (clean) valid.add(clean);
  }
  if (valid.size === 0) return [{ text }];
  const parts: MentionTextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(MENTION_TEXT)) {
    const prefix = match[1] ?? "";
    const raw = match[2]!;
    const trimmed = raw.replace(/(?:[\u200B-\u200D\u2060\uFEFF]*[-_])+$/, "");
    const lower = trimmed.replace(ZERO_WIDTH, "").toLowerCase();
    if (!valid.has(lower)) continue;
    const start = match.index! + prefix.length;
    const end = start + 1 + trimmed.length;
    if (start > last) parts.push({ text: text.slice(last, start) });
    parts.push({ text: text.slice(start, end), handle: lower });
    last = end;
  }
  if (parts.length === 0) return [{ text }];
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}

export const BOT_COLOR_CLASSES: Record<
  string,
  { badge: string; border: string; text: string; chip: string; dot: string }
> = {
  emerald: {
    badge: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/35",
    border: "border-emerald-500/40",
    text: "text-emerald-700 dark:text-emerald-400",
    chip: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
    dot: "bg-emerald-600 dark:bg-emerald-400",
  },
  sky: {
    badge: "bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/35",
    border: "border-sky-500/40",
    text: "text-sky-700 dark:text-sky-400",
    chip: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
    dot: "bg-sky-600 dark:bg-sky-400",
  },
  amber: {
    badge: "bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/35",
    border: "border-amber-500/40",
    text: "text-amber-700 dark:text-amber-400",
    chip: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
    dot: "bg-amber-600 dark:bg-amber-400",
  },
  violet: {
    badge: "bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/35",
    border: "border-violet-500/40",
    text: "text-violet-700 dark:text-violet-400",
    chip: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
    dot: "bg-violet-600 dark:bg-violet-400",
  },
  rose: {
    badge: "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/35",
    border: "border-rose-500/40",
    text: "text-rose-700 dark:text-rose-400",
    chip: "bg-rose-500/15 text-rose-700 dark:text-rose-300",
    dot: "bg-rose-600 dark:bg-rose-400",
  },
  cyan: {
    badge: "bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/35",
    border: "border-cyan-500/40",
    text: "text-cyan-700 dark:text-cyan-400",
    chip: "bg-cyan-500/15 text-cyan-700 dark:text-cyan-300",
    dot: "bg-cyan-600 dark:bg-cyan-400",
  },
};

export function botColorStyle(color?: string | null) {
  return BOT_COLOR_CLASSES[(color ?? "emerald").toLowerCase()] ?? BOT_COLOR_CLASSES.emerald!;
}
