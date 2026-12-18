/** A run of plain text, or a known `/command` or `/skill` mention. */
export interface CommandMentionPart {
  text: string;
  command: boolean;
}

const PREFIX = String.raw`(^|[\s(\[{"'])`;
const SUFFIX = String.raw`(?=$|[\s.,;:!?)\]}'"])`;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Splits text into plain and command/skill runs. Only names the session advertises are
 * formatted, so paths such as `/usr/bin` and unknown slashes stay untouched.
 */
export function splitCommandMentions(text: string, names: string[]): CommandMentionPart[] {
  const unique = [...new Set(names.filter(Boolean))].sort((a, b) => b.length - a.length);
  if (unique.length === 0 || !text.includes("/")) return [{ text, command: false }];

  const pattern = new RegExp(
    `${PREFIX}/(${unique.map(escapeRegExp).join("|")})${SUFFIX}`,
    "g",
  );
  const parts: CommandMentionPart[] = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    const prefix = match[1] ?? "";
    const command = `/${match[2]}`;
    const start = index + prefix.length;
    if (start > last) parts.push({ text: text.slice(last, start), command: false });
    parts.push({ text: command, command: true });
    last = start + command.length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), command: false });
  return parts.length > 0 ? parts : [{ text, command: false }];
}
