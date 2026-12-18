import { For, createMemo } from "solid-js";
import { splitCommandMentions } from "../../lib/command-mentions";

/** Renders known `/command` and `/skill` mentions as inline code. */
export function CommandMentions(props: { text: string; commands: string[] }) {
  const parts = createMemo(() => splitCommandMentions(props.text, props.commands));
  return (
    <For each={parts()}>
      {(part) =>
        part.command ? (
          <code
            data-command-mention={part.text}
            class="rounded bg-black/25 px-1 py-0.5 font-mono text-[12px] text-emerald-300 break-words"
          >
            {part.text}
          </code>
        ) : (
          part.text
        )
      }
    </For>
  );
}
