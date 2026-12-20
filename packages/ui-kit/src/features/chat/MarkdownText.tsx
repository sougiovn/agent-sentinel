import { For, Match, Show, Switch, createMemo, createSignal } from "solid-js";
import { parseMarkdown, type InlineToken } from "../../lib/markdown";
import { useOpenExternal } from "../../components/links";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { usePlatform } from "../../platform";
import { CommandMentions } from "./CommandMentions";

function plainTextFromTokens(tokens: InlineToken[]): string {
  let out = "";
  for (const tok of tokens) {
    if (tok.type === "text" || tok.type === "code") {
      out += tok.text;
    } else {
      out += plainTextFromTokens(tok.children);
    }
  }
  return out;
}

function FileLinkChip(props: {
  children: InlineToken[];
  path: string;
  lineRef?: string;
}) {
  const platform = usePlatform();
  const [copied, setCopied] = createSignal(false);

  const fullCopyText = createMemo(() =>
    props.lineRef ? `${props.path}:${props.lineRef}` : props.path,
  );

  const showLineSuffix = createMemo(() => {
    if (!props.lineRef) return false;
    const labelText = plainTextFromTokens(props.children);
    return !labelText.includes(props.lineRef);
  });

  async function handleCopy() {
    try {
      await platform.copyText(fullCopyText());
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard API may be unavailable on restricted origins
    }
  }

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      title={`${fullCopyText()} (tap to copy path)`}
      class="inline-flex max-w-full items-baseline gap-1 rounded-md border border-accent-gold/40 bg-accent-gold-soft/70 px-1.5 py-0.5 text-left font-mono text-[12px] leading-snug text-action underline decoration-action/45 underline-offset-2 transition-colors hover:bg-accent-gold-soft active:bg-accent-gold-soft cursor-pointer break-words align-baseline"
    >
      <span class="min-w-0 break-words">
        <InlineRuns tokens={props.children} />
        <Show when={showLineSuffix()}>
          <span class="text-action/75">:{props.lineRef}</span>
        </Show>
      </span>
      <Show when={copied()}>
        <PhosphorIcon name="check" class="h-3 w-3 shrink-0 text-status-running" />
      </Show>
    </button>
  );
}

function InlineRuns(props: {
  tokens: InlineToken[];
  commands?: string[];
  mentionHandles?: readonly string[];
  mentionClass?: (handle: string) => string | undefined;
}) {
  const openExternal = useOpenExternal();
  return (
    <For each={props.tokens}>
      {(tok) => (
        <Switch>
          <Match when={tok.type === "code"}>
            <code class="rounded border border-border/70 bg-muted px-1.5 py-0.5 font-mono text-[12px] text-action break-words">
              {tok.type === "code" ? tok.text : ""}
            </code>
          </Match>
          <Match when={tok.type === "bold"}>
            <strong class="font-semibold text-foreground">
              <InlineRuns tokens={tok.type === "bold" ? tok.children : []} commands={props.commands} mentionHandles={props.mentionHandles} mentionClass={props.mentionClass} />
            </strong>
          </Match>
          <Match when={tok.type === "italic"}>
            <em class="italic">
              <InlineRuns tokens={tok.type === "italic" ? tok.children : []} commands={props.commands} mentionHandles={props.mentionHandles} mentionClass={props.mentionClass} />
            </em>
          </Match>
          <Match when={tok.type === "strike"}>
            <del class="line-through text-muted-foreground">
              <InlineRuns tokens={tok.type === "strike" ? tok.children : []} commands={props.commands} mentionHandles={props.mentionHandles} mentionClass={props.mentionClass} />
            </del>
          </Match>
          <Match when={tok.type === "link"}>
            <a
              href={tok.type === "link" ? tok.href : "#"}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => {
                if (tok.type !== "link") return;
                e.preventDefault();
                openExternal(tok.href);
              }}
              title={
                tok.type === "link" ? (tok.title || tok.href) : undefined
              }
              class={[
                "text-action underline decoration-action/60 underline-offset-2 hover:text-action-hover active:text-action-hover",
                tok.type === "link" && tok.isRawUrl ? "break-all" : "break-words",
              ].join(" ")}
            >
              <InlineRuns tokens={tok.type === "link" ? tok.children : []} commands={props.commands} mentionHandles={props.mentionHandles} mentionClass={props.mentionClass} />
            </a>
          </Match>
          <Match when={tok.type === "file_link"}>
            <FileLinkChip
              children={tok.type === "file_link" ? tok.children : []}
              path={tok.type === "file_link" ? tok.path : ""}
              lineRef={tok.type === "file_link" ? tok.lineRef : undefined}
            />
          </Match>
          <Match when={tok.type === "text"}>
            <CommandMentions
              text={tok.type === "text" ? tok.text : ""}
              commands={props.commands ?? []}
              mentionHandles={props.mentionHandles}
              mentionClass={props.mentionClass}
            />
          </Match>
        </Switch>
      )}
    </For>
  );
}

function CodeBlock(props: { lang: string; code: string }) {
  const platform = usePlatform();
  const [copied, setCopied] = createSignal(false);

  async function handleCopy() {
    try {
      await platform.copyText(props.code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API may be unavailable on non-HTTPS origins
    }
  }

  return (
    <div class="my-2 overflow-hidden rounded-lg border border-border bg-code-surface">
      <div class="flex items-center justify-between border-b border-border/80 bg-muted/80 px-3 py-1.5">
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
      <pre class="overflow-x-auto p-3 font-mono text-[12px] leading-relaxed text-foreground">
        <code>{props.code}</code>
      </pre>
    </div>
  );
}

export function MarkdownText(props: {
  text: string;
  class?: string;
  commands?: string[];
  mentionHandles?: readonly string[];
  mentionClass?: (handle: string) => string | undefined;
}) {
  const blocks = createMemo(() => parseMarkdown(props.text));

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
                <InlineRuns tokens={block.type === "heading" ? block.tokens : []} commands={props.commands} mentionHandles={props.mentionHandles} mentionClass={props.mentionClass} />
              </div>
            </Match>
            <Match when={block.type === "blockquote"}>
              <blockquote class="border-l-2 border-border-strong pl-3 text-muted-foreground whitespace-pre-wrap">
                <InlineRuns tokens={block.type === "blockquote" ? block.tokens : []} commands={props.commands} mentionHandles={props.mentionHandles} mentionClass={props.mentionClass} />
              </blockquote>
            </Match>
            <Match when={block.type === "table"}>
              <div class="my-2 overflow-x-auto rounded-lg border border-border">
                <table class="w-full border-collapse text-left text-xs">
                  <thead class="bg-muted text-muted-foreground">
                    <tr>
                      <For each={block.type === "table" ? block.headers : []}>
                        {(cell) => (
                          <th class="border-b border-border px-2.5 py-1.5 font-semibold">
                            <InlineRuns tokens={cell} commands={props.commands} mentionHandles={props.mentionHandles} mentionClass={props.mentionClass} />
                          </th>
                        )}
                      </For>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-border/70">
                    <For each={block.type === "table" ? block.rows : []}>
                      {(row) => (
                        <tr>
                          <For each={row}>
                            {(cell) => (
                              <td class="px-2.5 py-1.5 align-top">
                                <InlineRuns tokens={cell} commands={props.commands} mentionHandles={props.mentionHandles} mentionClass={props.mentionClass} />
                              </td>
                            )}
                          </For>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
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
                        <InlineRuns tokens={item} commands={props.commands} mentionHandles={props.mentionHandles} mentionClass={props.mentionClass} />
                      </li>
                    )}
                  </For>
                </ol>
              ) : (
                <ul class="list-disc space-y-1 pl-5">
                  <For each={block.type === "list" ? block.items : []}>
                    {(item) => (
                      <li>
                        <InlineRuns tokens={item} commands={props.commands} mentionHandles={props.mentionHandles} mentionClass={props.mentionClass} />
                      </li>
                    )}
                  </For>
                </ul>
              )}
            </Match>
            <Match when={block.type === "paragraph"}>
              <p class="whitespace-pre-wrap">
                <InlineRuns tokens={block.type === "paragraph" ? block.tokens : []} commands={props.commands} mentionHandles={props.mentionHandles} mentionClass={props.mentionClass} />
              </p>
            </Match>
          </Switch>
        )}
      </For>
    </div>
  );
}
