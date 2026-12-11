import type { AgentCommandInfo } from "../daemon/generated/protocol";

/** The `/command` token at the caret, wherever it starts in the message. */
export interface SlashCommandToken {
  start: number;
  end: number;
  query: string;
}

/**
 * The slash-command token under the caret. Commands can be typed anywhere, but a token that
 * contains another `/` (a path such as `/usr/bin`) is left alone.
 */
export function findSlashCommandToken(text: string, cursorPos: number): SlashCommandToken | null {
  if (cursorPos < 0) return null;
  const pos = Math.max(0, Math.min(cursorPos, text.length));
  let start = pos;
  while (start > 0 && !/\s/.test(text[start - 1]!)) start--;
  if (text[start] !== "/") return null;
  let end = start;
  while (end < text.length && !/\s/.test(text[end]!)) end++;
  if (pos < start || pos > end) return null;
  const query = text.slice(start + 1, end);
  if (query.includes("/")) return null;
  return { start, end, query };
}

/** Name-prefix matches first, then name substrings, then description matches; ties keep agent order. */
export function filterSlashCommands(commands: AgentCommandInfo[], query: string): AgentCommandInfo[] {
  const q = query.trim().toLowerCase();
  if (!q) return commands;
  return commands
    .map((command, index) => {
      const name = command.name.toLowerCase();
      const rank = name.startsWith(q)
        ? 0
        : name.includes(q)
          ? 1
          : command.description.toLowerCase().includes(q)
            ? 2
            : -1;
      return { command, index, rank };
    })
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.command);
}

/**
 * Replaces the typed token with `/name ` and leaves the caret ready for arguments. Skills are
 * inline, so they stay wherever they were mentioned. ACP only runs a command at the start of the
 * prompt, so a command picked mid-message moves to the front and the rest of the draft becomes
 * its input.
 */
export function applySlashCommand(
  text: string,
  token: SlashCommandToken,
  name: string,
  inline = false,
): { text: string; cursorPos: number } {
  const before = text.slice(0, token.start);
  const after = text.slice(token.end);
  const insertion = `/${name} `;
  if (inline || before.trim().length === 0) {
    const nextText = `${before}${insertion}${after.startsWith(" ") ? after.slice(1) : after}`;
    return { text: nextText, cursorPos: before.length + insertion.length };
  }
  const leading = before.replace(/^\s+/, "");
  const rest = after.trim().length === 0
    ? leading
    : `${leading.trimEnd()} ${after.trimStart()}`;
  const nextText = `${insertion}${rest}`;
  return { text: nextText, cursorPos: nextText.length };
}
