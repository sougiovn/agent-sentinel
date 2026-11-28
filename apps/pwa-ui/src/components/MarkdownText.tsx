import { For, Match, Switch, createMemo, createSignal } from "solid-js";

type Block =
  | { type: "code"; lang: string; code: string }
  | { type: "heading"; level: number; text: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "blockquote"; text: string }
  | { type: "hr" }
  | { type: "paragraph"; text: string };

type InlineToken =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "bold"; text: string }
  | { type: "italic"; text: string }
  | { type: "strike"; text: string }
  | { type: "link"; label: string; href: string };

function isSafeHref(href: string): boolean {
  const trimmed = href.trim().toLowerCase();
  return (
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("mailto:")
  );
}

function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = trimmed.match(/^```([a-zA-Z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] || "";
      i += 1;
      const codeLines: string[] = [];
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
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

    // Heading
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      blocks.push({
        type: "heading",
        level: headingMatch[1]!.length,
        text: headingMatch[2]!.trim(),
      });
      i += 1;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        qLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ type: "blockquote", text: qLines.join("\n") });
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*[-*+]\s+/, ""));
        i += 1;
      }
      blocks.push({ type: "list", ordered: false, items });
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*\d+\.\s+/, ""));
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
        curTrim.startsWith("```") ||
        /^#{1,4}\s+/.test(cur) ||
        curTrim.startsWith(">") ||
        /^[-*+]\s+/.test(curTrim) ||
        /^\d+\.\s+/.test(curTrim) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(curTrim)
      ) {
        break;
      }
      pLines.push(cur);
      i += 1;
    }
    if (pLines.length > 0) {
      blocks.push({ type: "paragraph", text: pLines.join("\n") });
    }
  }

  return blocks;
}

function parseInline(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  const pattern =
    /(`[^`\n]+`)|(\[([^\]]+)\]\(([^)\s]+)\))|(\*\*([^*\n]+)\*\*)|(__([^_\n]+)__)|(~~([^~\n]+)~~)|(\*([^*\n]+)\*)|(_([^_\n]+)_)|(https?:\/\/[^\s<>()]+)/g;

  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIdx) {
      tokens.push({ type: "text", text: text.slice(lastIdx, match.index) });
    }

    if (match[1]) {
      tokens.push({ type: "code", text: match[1].slice(1, -1) });
    } else if (match[2] && match[3] && match[4]) {
      if (isSafeHref(match[4])) {
        tokens.push({ type: "link", label: match[3], href: match[4] });
      } else {
        tokens.push({ type: "text", text: match[2] });
      }
    } else if (match[5] && match[6]) {
      tokens.push({ type: "bold", text: match[6] });
    } else if (match[7] && match[8]) {
      tokens.push({ type: "bold", text: match[8] });
    } else if (match[9] && match[10]) {
      tokens.push({ type: "strike", text: match[10] });
    } else if (match[11] && match[12]) {
      tokens.push({ type: "italic", text: match[12] });
    } else if (match[13] && match[14]) {
      tokens.push({ type: "italic", text: match[14] });
    } else if (match[15]) {
      tokens.push({ type: "link", label: match[15], href: match[15] });
    }

    lastIdx = pattern.lastIndex;
  }

  if (lastIdx < text.length) {
    tokens.push({ type: "text", text: text.slice(lastIdx) });
  }

  return tokens;
}

function InlineRuns(props: { text: string }) {
  const tokens = createMemo(() => parseInline(props.text));
  return (
    <For each={tokens()}>
      {(tok) => (
        <Switch>
          <Match when={tok.type === "code"}>
            <code class="rounded bg-zinc-800/90 px-1.5 py-0.5 font-mono text-[12px] text-emerald-300 break-words">
              {tok.type === "code" ? tok.text : ""}
            </code>
          </Match>
          <Match when={tok.type === "bold"}>
            <strong class="font-semibold text-foreground">
              {tok.type === "bold" ? tok.text : ""}
            </strong>
          </Match>
          <Match when={tok.type === "italic"}>
            <em class="italic">{tok.type === "italic" ? tok.text : ""}</em>
          </Match>
          <Match when={tok.type === "strike"}>
            <del class="line-through text-muted-foreground">
              {tok.type === "strike" ? tok.text : ""}
            </del>
          </Match>
          <Match when={tok.type === "link"}>
            <a
              href={tok.type === "link" ? tok.href : "#"}
              target="_blank"
              rel="noopener noreferrer"
              class="text-sky-400 underline underline-offset-2 break-all"
            >
              {tok.type === "link" ? tok.label : ""}
            </a>
          </Match>
          <Match when={tok.type === "text"}>
            <span>{tok.type === "text" ? tok.text : ""}</span>
          </Match>
        </Switch>
      )}
    </For>
  );
}

function CodeBlock(props: { lang: string; code: string }) {
  const [copied, setCopied] = createSignal(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(props.code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API may be unavailable on non-HTTPS origins
    }
  }

  return (
    <div class="my-2 overflow-hidden rounded-lg border border-border bg-[#0c0d10]">
      <div class="flex items-center justify-between border-b border-border/80 bg-zinc-900/90 px-3 py-1.5">
        <span class="font-mono text-[11px] uppercase tracking-wide text-muted-foreground">
          {props.lang || "code"}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          class="rounded border border-border bg-secondary px-2 py-0.5 text-[11px] font-medium text-foreground active:bg-accent"
        >
          {copied() ? "Copied" : "Copy"}
        </button>
      </div>
      <pre class="overflow-x-auto p-3 font-mono text-[12px] leading-relaxed text-zinc-100">
        <code>{props.code}</code>
      </pre>
    </div>
  );
}

export function MarkdownText(props: { text: string; class?: string }) {
  const blocks = createMemo(() => parseBlocks(props.text));

  return (
    <div class={["space-y-2 text-[14px] leading-relaxed break-words", props.class ?? ""].join(" ")}>
      <For each={blocks()}>
        {(block) => (
          <Switch>
            <Match when={block.type === "code"}>
              <CodeBlock
                lang={block.type === "code" ? block.lang : ""}
                code={block.type === "code" ? block.code : ""}
              />
            </Match>
            <Match when={block.type === "heading"}>
              <div
                class={[
                  "font-semibold text-foreground tracking-tight",
                  block.type === "heading" && block.level === 1
                    ? "text-base pt-1"
                    : block.type === "heading" && block.level === 2
                      ? "text-[15px] pt-1"
                      : "text-sm pt-0.5",
                ].join(" ")}
              >
                <InlineRuns text={block.type === "heading" ? block.text : ""} />
              </div>
            </Match>
            <Match when={block.type === "blockquote"}>
              <blockquote class="border-l-2 border-zinc-600 pl-3 text-muted-foreground whitespace-pre-wrap">
                <InlineRuns text={block.type === "blockquote" ? block.text : ""} />
              </blockquote>
            </Match>
            <Match when={block.type === "hr"}>
              <hr class="border-border my-2" />
            </Match>
            <Match when={block.type === "list"}>
              {block.type === "list" && block.ordered ? (
                <ol class="list-decimal space-y-1 pl-5">
                  <For each={block.items}>
                    {(item) => (
                      <li>
                        <InlineRuns text={item} />
                      </li>
                    )}
                  </For>
                </ol>
              ) : (
                <ul class="list-disc space-y-1 pl-5">
                  <For each={block.type === "list" ? block.items : []}>
                    {(item) => (
                      <li>
                        <InlineRuns text={item} />
                      </li>
                    )}
                  </For>
                </ul>
              )}
            </Match>
            <Match when={block.type === "paragraph"}>
              <p class="whitespace-pre-wrap">
                <InlineRuns text={block.type === "paragraph" ? block.text : ""} />
              </p>
            </Match>
          </Switch>
        )}
      </For>
    </div>
  );
}
