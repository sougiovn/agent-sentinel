export type MarkdownBlock =
  | { type: "code"; lang: string; code: string }
  | { type: "heading"; level: number; tokens: InlineToken[] }
  | { type: "list"; ordered: boolean; items: InlineToken[][] }
  | { type: "blockquote"; tokens: InlineToken[] }
  | { type: "table"; headers: InlineToken[][]; rows: InlineToken[][][] }
  | { type: "hr" }
  | { type: "paragraph"; tokens: InlineToken[] };

export type InlineToken =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "bold"; children: InlineToken[] }
  | { type: "italic"; children: InlineToken[] }
  | { type: "strike"; children: InlineToken[] }
  | { type: "link"; children: InlineToken[]; href: string; title?: string; isRawUrl?: boolean }
  | {
      type: "file_link";
      children: InlineToken[];
      path: string;
      lineRef?: string;
      rawHref: string;
    };

export interface RefDefinition {
  href: string;
  title?: string;
}

const MAX_INLINE_DEPTH = 8;

function normalizeRefLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[a-zA-Z0-9_]/.test(ch);
}

function isWhitespace(ch: string | undefined): boolean {
  return ch !== undefined && /\s/.test(ch);
}

type ClassifiedHref =
  | { kind: "web"; href: string }
  | { kind: "file"; path: string; lineRef?: string; rawHref: string }
  | { kind: "unsafe" };

function extractFilePathAndLine(raw: string): { path: string; lineRef?: string } {
  let withoutScheme = raw;
  if (/^file:\/\//i.test(withoutScheme)) {
    withoutScheme = withoutScheme.replace(/^file:\/\/(?:localhost)?/i, "");
  }

  let lineRef: string | undefined;
  const hashIdx = withoutScheme.indexOf("#");
  if (hashIdx >= 0) {
    const frag = withoutScheme.slice(hashIdx + 1);
    withoutScheme = withoutScheme.slice(0, hashIdx);
    const lineMatch = frag.match(/^L?(\d+(?:-L?\d+)?)$/i);
    if (lineMatch) {
      lineRef = lineMatch[1]!.replace(/L/gi, "");
    } else if (frag.length > 0) {
      lineRef = frag;
    }
  }

  try {
    withoutScheme = decodeURIComponent(withoutScheme);
  } catch {
    // Keep undecoded path if percent-encoding is malformed
  }

  return { path: withoutScheme || raw, lineRef };
}

export function classifyHref(rawHref: string): ClassifiedHref {
  const trimmed = rawHref.trim();
  if (!trimmed) return { kind: "unsafe" };

  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("http://") ||
    lower.startsWith("https://") ||
    lower.startsWith("mailto:")
  ) {
    return { kind: "web", href: trimmed };
  }

  if (lower.startsWith("file://")) {
    const { path, lineRef } = extractFilePathAndLine(trimmed);
    return { kind: "file", path, lineRef, rawHref: trimmed };
  }

  // Block dangerous schemes (javascript:, data:, vbscript:, etc.)
  const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  if (schemeMatch) {
    return { kind: "unsafe" };
  }

  // Same-origin hash or app route link
  if (trimmed.startsWith("#") || (trimmed.startsWith("/") && !trimmed.startsWith("//"))) {
    // Absolute filesystem paths (e.g. /home/user/... or /Users/...) are file references, not web routes
    if (/^\/(?:home|Users|tmp|var|etc|opt|usr|root)\//.test(trimmed)) {
      const { path, lineRef } = extractFilePathAndLine(trimmed);
      return { kind: "file", path, lineRef, rawHref: trimmed };
    }
    return { kind: "web", href: trimmed };
  }

  // Protocol-relative URLs like //example.com
  if (trimmed.startsWith("//")) {
    return { kind: "unsafe" };
  }

  // Relative file links like ./README.md, ../foo.ts, src/App.tsx#L10
  const { path, lineRef } = extractFilePathAndLine(trimmed);
  return { kind: "file", path, lineRef, rawHref: trimmed };
}

/**
 * First pass: collect reference-style link definitions outside fenced code blocks
 * (e.g. `[docs]: https://example.com "Title"`) and return cleaned lines.
 */
function extractRefDefinitions(lines: string[]): {
  cleanedLines: string[];
  refDefs: Map<string, RefDefinition>;
} {
  const refDefs = new Map<string, RefDefinition>();
  const cleanedLines: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inFence) {
      const openFence = trimmed.match(/^(`{3,}|~{3,})/);
      if (openFence) {
        inFence = true;
        fenceChar = openFence[1]![0]!;
        fenceLen = openFence[1]!.length;
        cleanedLines.push(line);
        continue;
      }

      // Reference definition: [label]: <url> "title"  OR  [label]: url "title"
      const refMatch = line.match(
        /^\s{0,3}\[([^\]]+)\]:\s*(?:<([^>\n]+)>|([^\s]+))(?:\s+(?:"([^"\n]*)"|'([^'\n]*)'|\(([^)\n]*)\)))?\s*$/,
      );
      if (refMatch) {
        const key = normalizeRefLabel(refMatch[1]!);
        const href = (refMatch[2] ?? refMatch[3] ?? "").trim();
        const title = refMatch[4] ?? refMatch[5] ?? refMatch[6];
        if (key && href && !refDefs.has(key)) {
          refDefs.set(key, { href, title: title || undefined });
        }
        continue;
      }
    } else {
      const closeRe = new RegExp(`^${fenceChar === "`" ? "`" : "~"}{${fenceLen},}\\s*$`);
      if (closeRe.test(trimmed)) {
        inFence = false;
      }
    }

    cleanedLines.push(line);
  }

  return { cleanedLines, refDefs };
}

function findMatchingBracket(text: string, openIdx: number): number {
  let depth = 0;
  let i = openIdx;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const end = findClosingBackticks(text, i);
      if (end >= 0) {
        i = end;
        continue;
      }
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function findClosingBackticks(text: string, startIdx: number): number {
  let tickCount = 0;
  while (startIdx + tickCount < text.length && text[startIdx + tickCount] === "`") {
    tickCount += 1;
  }
  if (tickCount === 0) return -1;

  let i = startIdx + tickCount;
  while (i < text.length) {
    if (text[i] === "`") {
      let run = 0;
      while (i + run < text.length && text[i + run] === "`") {
        run += 1;
      }
      if (run === tickCount) {
        return i + run;
      }
      i += run;
    } else {
      i += 1;
    }
  }
  return -1;
}

function parseLinkDestination(
  text: string,
  openParenIdx: number,
): { href: string; title?: string; endIdx: number } | null {
  let i = openParenIdx + 1;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;
  if (i >= text.length) return null;

  let href = "";
  if (text[i] === "<") {
    i += 1;
    const start = i;
    while (i < text.length && text[i] !== ">" && text[i] !== "\n") {
      if (text[i] === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      i += 1;
    }
    if (i >= text.length || text[i] !== ">") return null;
    href = text.slice(start, i);
    i += 1;
  } else {
    const start = i;
    let parenDepth = 0;
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\n") {
        break;
      }
      if (ch === "(") {
        parenDepth += 1;
      } else if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth -= 1;
      }
      i += 1;
    }
    href = text.slice(start, i);
  }

  if (!href) return null;

  // Optional whitespace and optional title
  let wsStart = i;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;

  let title: string | undefined;
  if (i > wsStart && i < text.length && (text[i] === '"' || text[i] === "'" || text[i] === "(")) {
    const openQuote = text[i]!;
    const closeQuote = openQuote === "(" ? ")" : openQuote;
    i += 1;
    const tStart = i;
    while (i < text.length && text[i] !== closeQuote && text[i] !== "\n") {
      if (text[i] === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      i += 1;
    }
    if (i >= text.length || text[i] !== closeQuote) return null;
    title = text.slice(tStart, i);
    i += 1;
    while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;
  }

  if (i >= text.length || text[i] !== ")") return null;

  // Unescape common escaped characters in href
  const cleanHref = href.replace(/\\([()\\])/g, "$1");
  return { href: cleanHref, title, endIdx: i + 1 };
}

function findEmphasisClose(
  text: string,
  startIdx: number,
  delim: string,
  requireWordBoundary: boolean,
): number {
  const len = delim.length;
  let i = startIdx;
  while (i <= text.length - len) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const codeEnd = findClosingBackticks(text, i);
      if (codeEnd >= 0) {
        i = codeEnd;
        continue;
      }
    }
    if (ch === "\n") {
      return -1;
    }
    if (text.startsWith(delim, i)) {
      // Avoid matching `**` as single `*` when closing `*`
      if (len === 1 && text[i + 1] === delim) {
        i += 2;
        continue;
      }
      // For `***bold italic***`, keep the inner `*` inside the `**` span
      if (len === 2 && text[startIdx] === delim[0] && text[i + 2] === delim[0]) {
        i += 1;
        continue;
      }
      const prev = text[i - 1];
      const next = text[i + len];
      const validClose =
        !isWhitespace(prev) && (!requireWordBoundary || !isWordChar(next));
      if (validClose && i > startIdx) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function trimBareUrl(raw: string): string {
  let url = raw;
  while (url.length > 0) {
    const last = url[url.length - 1]!;
    if (last === "." || last === "," || last === ";" || last === ":" || last === "!" || last === "?" || last === "'" || last === '"') {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const opens = (url.match(/\(/g) ?? []).length;
      const closes = (url.match(/\)/g) ?? []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    if (last === "]") {
      const opens = (url.match(/\[/g) ?? []).length;
      const closes = (url.match(/\]/g) ?? []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    if (last === "}") {
      const opens = (url.match(/\{/g) ?? []).length;
      const closes = (url.match(/\}/g) ?? []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

function pushText(tokens: InlineToken[], str: string) {
  if (!str) return;
  const last = tokens[tokens.length - 1];
  if (last && last.type === "text") {
    last.text += str;
  } else {
    tokens.push({ type: "text", text: str });
  }
}

function buildLinkToken(
  labelTokens: InlineToken[],
  rawHref: string,
  title?: string,
  isRawUrl = false,
): InlineToken[] {
  const classified = classifyHref(rawHref);
  if (classified.kind === "web") {
    return [
      {
        type: "link",
        children: labelTokens,
        href: classified.href,
        title,
        isRawUrl,
      },
    ];
  }
  if (classified.kind === "file") {
    return [
      {
        type: "file_link",
        children: labelTokens,
        path: classified.path,
        lineRef: classified.lineRef,
        rawHref: classified.rawHref,
      },
    ];
  }
  // Unsafe href: render label safely without a clickable link
  return labelTokens;
}

export function parseInline(
  text: string,
  refDefs: Map<string, RefDefinition> = new Map(),
  depth = 0,
  insideLink = false,
): InlineToken[] {
  if (depth >= MAX_INLINE_DEPTH || !text) {
    return text ? [{ type: "text", text }] : [];
  }

  const tokens: InlineToken[] = [];
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;

    // 1. Backslash escape
    if (ch === "\\" && i + 1 < text.length && /[\\`*_[\]()#+\-.!~<>]/.test(text[i + 1]!)) {
      pushText(tokens, text[i + 1]!);
      i += 2;
      continue;
    }

    // 2. Inline code span
    if (ch === "`") {
      let tickCount = 0;
      while (i + tickCount < text.length && text[i + tickCount] === "`") {
        tickCount += 1;
      }
      const closeEnd = findClosingBackticks(text, i);
      if (closeEnd >= 0) {
        let content = text.slice(i + tickCount, closeEnd - tickCount);
        if (
          content.length >= 2 &&
          content.startsWith(" ") &&
          content.endsWith(" ") &&
          content.trim().length > 0
        ) {
          content = content.slice(1, -1);
        }
        tokens.push({ type: "code", text: content });
        i = closeEnd;
        continue;
      }
      pushText(tokens, text.slice(i, i + tickCount));
      i += tickCount;
      continue;
    }

    // 3. Autolinks: <https://...>, <http://...>, <mailto:...>, <file://...>, <user@host>
    if (ch === "<" && !insideLink) {
      const closeAngle = text.indexOf(">", i + 1);
      if (closeAngle > i + 1) {
        const inner = text.slice(i + 1, closeAngle);
        if (!/\s/.test(inner)) {
          if (/^(?:https?:\/\/|mailto:|file:\/\/)/i.test(inner)) {
            const labelText = inner.replace(/^mailto:/i, "");
            tokens.push(
              ...buildLinkToken([{ type: "text", text: labelText }], inner, undefined, true),
            );
            i = closeAngle + 1;
            continue;
          }
          if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(inner)) {
            tokens.push({
              type: "link",
              children: [{ type: "text", text: inner }],
              href: `mailto:${inner}`,
              isRawUrl: true,
            });
            i = closeAngle + 1;
            continue;
          }
        }
      }
    }

    // 4. Markdown links: [label](url "title"), [label][ref], [label][], [label]
    if (ch === "[" && !insideLink) {
      const closeBracket = findMatchingBracket(text, i);
      if (closeBracket > i + 1) {
        const labelRaw = text.slice(i + 1, closeBracket);
        const afterBracket = closeBracket + 1;

        // 4a. Inline link: [label](dest)
        if (text[afterBracket] === "(") {
          const dest = parseLinkDestination(text, afterBracket);
          if (dest) {
            const children = parseInline(labelRaw, refDefs, depth + 1, true);
            tokens.push(...buildLinkToken(children, dest.href, dest.title, false));
            i = dest.endIdx;
            continue;
          }
        }

        // 4b. Reference link: [label][ref] or [label][]
        if (text[afterBracket] === "[") {
          const refClose = text.indexOf("]", afterBracket + 1);
          if (refClose > afterBracket) {
            const refRaw = text.slice(afterBracket + 1, refClose);
            const lookupKey = normalizeRefLabel(refRaw || labelRaw);
            const def = refDefs.get(lookupKey);
            if (def) {
              const children = parseInline(labelRaw, refDefs, depth + 1, true);
              tokens.push(...buildLinkToken(children, def.href, def.title, false));
              i = refClose + 1;
              continue;
            }
          }
        }

        // 4c. Shortcut reference link: [label]
        if (text[afterBracket] !== "(" && text[afterBracket] !== "[") {
          const def = refDefs.get(normalizeRefLabel(labelRaw));
          if (def) {
            const children = parseInline(labelRaw, refDefs, depth + 1, true);
            tokens.push(...buildLinkToken(children, def.href, def.title, false));
            i = afterBracket;
            continue;
          }
        }
      }
    }

    // 5. Bold: **...** or __...__
    if (text.startsWith("**", i) && !isWhitespace(text[i + 2])) {
      const closeIdx = findEmphasisClose(text, i + 2, "**", false);
      if (closeIdx >= 0) {
        const inner = text.slice(i + 2, closeIdx);
        tokens.push({
          type: "bold",
          children: parseInline(inner, refDefs, depth + 1, insideLink),
        });
        i = closeIdx + 2;
        continue;
      }
    }

    if (
      text.startsWith("__", i) &&
      !isWordChar(text[i - 1]) &&
      !isWhitespace(text[i + 2])
    ) {
      const closeIdx = findEmphasisClose(text, i + 2, "__", true);
      if (closeIdx >= 0) {
        const inner = text.slice(i + 2, closeIdx);
        tokens.push({
          type: "bold",
          children: parseInline(inner, refDefs, depth + 1, insideLink),
        });
        i = closeIdx + 2;
        continue;
      }
    }

    // 6. Strikethrough: ~~...~~
    if (text.startsWith("~~", i) && !isWhitespace(text[i + 2])) {
      const closeIdx = findEmphasisClose(text, i + 2, "~~", false);
      if (closeIdx >= 0) {
        const inner = text.slice(i + 2, closeIdx);
        tokens.push({
          type: "strike",
          children: parseInline(inner, refDefs, depth + 1, insideLink),
        });
        i = closeIdx + 2;
        continue;
      }
    }

    // 7. Italic: *...* or _..._
    if (ch === "*" && text[i + 1] !== "*" && !isWhitespace(text[i + 1])) {
      const closeIdx = findEmphasisClose(text, i + 1, "*", false);
      if (closeIdx >= 0) {
        const inner = text.slice(i + 1, closeIdx);
        tokens.push({
          type: "italic",
          children: parseInline(inner, refDefs, depth + 1, insideLink),
        });
        i = closeIdx + 1;
        continue;
      }
    }

    if (
      ch === "_" &&
      text[i + 1] !== "_" &&
      !isWordChar(text[i - 1]) &&
      !isWhitespace(text[i + 1])
    ) {
      const closeIdx = findEmphasisClose(text, i + 1, "_", true);
      if (closeIdx >= 0) {
        const inner = text.slice(i + 1, closeIdx);
        tokens.push({
          type: "italic",
          children: parseInline(inner, refDefs, depth + 1, insideLink),
        });
        i = closeIdx + 1;
        continue;
      }
    }

    // 8. Bare URLs: https://..., http://..., www....
    if (!insideLink && (ch === "h" || ch === "H" || ch === "w" || ch === "W")) {
      const prev = text[i - 1];
      const validBoundary =
        prev === undefined || /[\s([{'"`:]/.test(prev);
      if (validBoundary) {
        const slice = text.slice(i);
        const urlMatch = slice.match(/^(?:https?:\/\/[^\s<>]+|www\.[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+[^\s<>]*)/i);
        if (urlMatch) {
          const clean = trimBareUrl(urlMatch[0]);
          if (clean.length > 0 && !/^https?:\/\/$/i.test(clean)) {
            const href = /^https?:\/\//i.test(clean) ? clean : `https://${clean}`;
            tokens.push({
              type: "link",
              children: [{ type: "text", text: clean }],
              href,
              isRawUrl: true,
            });
            i += clean.length;
            continue;
          }
        }
      }
    }

    pushText(tokens, ch);
    i += 1;
  }

  return tokens;
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      cur += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

export function parseMarkdown(markdown: string): MarkdownBlock[] {
  const rawLines = markdown.replace(/\r\n/g, "\n").split("\n");
  const { cleanedLines: lines, refDefs } = extractRefDefinitions(rawLines);
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block (``` or ~~~)
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})([a-zA-Z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      const lang = fenceMatch[2] || "";
      const closeRe = new RegExp(`^${fenceChar === "`" ? "`" : "~"}{${fenceLen},}\\s*$`);
      i += 1;
      const codeLines: string[] = [];
      while (i < lines.length && !closeRe.test(lines[i]!.trim())) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1; // skip closing fence
      blocks.push({ type: "code", lang, code: codeLines.join("\n") });
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // Heading (# through ######)
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      blocks.push({
        type: "heading",
        level: headingMatch[1]!.length,
        tokens: parseInline(headingMatch[2]!.trim(), refDefs),
      });
      i += 1;
      continue;
    }

    // GFM Table
    if (
      trimmed.includes("|") &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1]!)
    ) {
      const headerCells = splitTableRow(line).map((cell) => parseInline(cell, refDefs));
      i += 2;
      const rows: InlineToken[][][] = [];
      while (i < lines.length) {
        const curTrim = lines[i]!.trim();
        if (!curTrim || !curTrim.includes("|")) break;
        rows.push(splitTableRow(lines[i]!).map((cell) => parseInline(cell, refDefs)));
        i += 1;
      }
      blocks.push({ type: "table", headers: headerCells, rows });
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        qLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({
        type: "blockquote",
        tokens: parseInline(qLines.join("\n"), refDefs),
      });
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: InlineToken[][] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        items.push(parseInline(lines[i]!.replace(/^\s*[-*+]\s+/, ""), refDefs));
        i += 1;
      }
      blocks.push({ type: "list", ordered: false, items });
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: InlineToken[][] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(parseInline(lines[i]!.replace(/^\s*\d+\.\s+/, ""), refDefs));
        i += 1;
      }
      blocks.push({ type: "list", ordered: true, items });
      continue;
    }

    // Paragraph (consume consecutive plain lines)
    const pLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i]!;
      const curTrim = cur.trim();
      if (
        !curTrim ||
        /^(`{3,}|~{3,})/.test(curTrim) ||
        /^#{1,6}\s+/.test(cur) ||
        curTrim.startsWith(">") ||
        /^[-*+]\s+/.test(curTrim) ||
        /^\d+\.\s+/.test(curTrim) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(curTrim) ||
        (curTrim.includes("|") &&
          i + 1 < lines.length &&
          isTableSeparatorLine(lines[i + 1]!))
      ) {
        break;
      }
      pLines.push(cur);
      i += 1;
    }
    if (pLines.length > 0) {
      blocks.push({
        type: "paragraph",
        tokens: parseInline(pLines.join("\n"), refDefs),
      });
    }
  }

  return blocks;
}
