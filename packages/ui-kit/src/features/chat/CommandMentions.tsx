import { For, createMemo } from "solid-js";
import { splitCommandMentions } from "../../lib/command-mentions";
import { splitMentionText } from "../../lib/mentions";

/** Renders known `/command`, `/skill` and room `@mention` tokens in plain text. */
export function CommandMentions(props: {
  text: string;
  commands: string[];
  mentionHandles?: readonly string[];
  mentionClass?: (handle: string) => string | undefined;
}) {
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
        ) : props.mentionHandles?.length && props.mentionClass ? (
          <For each={splitMentionText(part.text, props.mentionHandles)}>
            {(piece) => {
              const cls = piece.handle ? props.mentionClass?.(piece.handle) : undefined;
              return piece.handle && cls ? (
                <span data-room-mention={piece.handle} class={cls}>
                  {piece.text}
                </span>
              ) : (
                piece.text
              );
            }}
          </For>
        ) : (
          part.text
        )
      }
    </For>
  );
}
