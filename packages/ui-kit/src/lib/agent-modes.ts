import type { SessionConfigChoice, SessionConfigOptionInfo } from "../daemon/generated/protocol";

/** Reachable from the mode menu only, never by cycling: it skips every permission prompt. */
export const MODES_OUTSIDE_CYCLE = ["bypassPermissions"];

/** The agent's permission-mode option (ACP category `mode`), if it has one. */
export function modeOption(options: SessionConfigOptionInfo[] | null | undefined): SessionConfigOptionInfo | null {
  return (options ?? []).find((o) => o.category?.toLowerCase() === "mode" || o.id.toLowerCase() === "mode") ?? null;
}

/** The mode after `current`, like Shift+Tab in Claude Code; skips the modes kept out of the cycle. */
export function nextMode(choices: SessionConfigChoice[], current: string): string | null {
  const cycle = choices.filter((c) => !MODES_OUTSIDE_CYCLE.includes(c.value));
  if (cycle.length === 0) return null;
  const at = cycle.findIndex((c) => c.value === current);
  return cycle[(at + 1) % cycle.length]!.value;
}

export function modeName(choices: SessionConfigChoice[], value: string | null | undefined): string | null {
  if (!value) return null;
  return choices.find((c) => c.value === value)?.name || value;
}

/** Chip colours by how much a mode lets the agent do unasked. */
export function modeTone(value: string | null | undefined): string {
  switch (value) {
    case "acceptEdits":
      return "bg-sky-500/20 text-sky-300";
    case "plan":
      return "bg-violet-500/20 text-violet-300";
    case "auto":
    case "dontAsk":
      return "bg-amber-500/20 text-amber-300";
    case "bypassPermissions":
      return "bg-red-500/20 text-red-300";
    default:
      return "bg-accent text-foreground";
  }
}
