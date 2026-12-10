import type { AgentCommandInfo } from "../daemon/generated/protocol";

/** The `/command` token being typed at the start of the composer. */
export interface SlashCommandToken {
  start: number;
  end: number;
  query: string;
}

/**
 * The active slash-command token, when the message starts with `/` and the caret is on the
 * command name. A space after the name ends the token, so argument text doesn't reopen it.
 */
export function findSlashCommandToken(text: string, cursorPos: number): SlashCommandToken | null {
  if (!text.startsWith("/")) return null;
  const pos = Math.max(0, Math.min(cursorPos, text.length));
  const match = /^\/([^\s]*)$/.exec(text.slice(0, pos));
  if (!match) return null;
  return { start: 0, end: pos, query: match[1] ?? "" };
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

/** Replaces the typed token with `/name ` and leaves the caret ready for arguments. */
export function applySlashCommand(
  text: string,
  token: SlashCommandToken,
  name: string,
): { text: string; cursorPos: number } {
  const prefix = text.slice(0, token.start);
  const suffix = text.slice(token.end);
  const insertion = `/${name} `;
  const nextText = `${prefix}${insertion}${suffix.startsWith(" ") ? suffix.slice(1) : suffix}`;
  return {
    text: nextText,
    cursorPos: prefix.length + insertion.length,
  };
}
