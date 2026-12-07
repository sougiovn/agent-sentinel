import { For, Show } from "solid-js";
import type { PromptFile } from "../daemon/generated/protocol";
import { fileSizeLabel } from "../lib/attachments";
import { PhosphorIcon } from "./PhosphorIcon";

export function PromptFileChip(props: { file: PromptFile; onRemove?: (file: PromptFile) => void }) {
  return (
    <span
      data-file-attachment=""
      class="inline-flex max-w-full shrink-0 items-center gap-1.5 rounded-full border border-border/80 bg-background/70 px-2.5 py-1 text-[11px] text-muted-foreground"
      title={`${props.file.name} · ${props.file.mime_type}`}
    >
      <PhosphorIcon name="file" class="h-3.5 w-3.5 shrink-0" />
      <span class="max-w-56 truncate font-medium text-foreground">{props.file.name}</span>
      <Show when={props.file.size > 0}>
        <span class="shrink-0 opacity-75">{fileSizeLabel(props.file.size)}</span>
      </Show>
      <Show when={props.onRemove}>
        {(remove) => (
          <button
            type="button"
            onClick={() => remove()(props.file)}
            class="flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground active:bg-accent pointer-coarse:h-5 pointer-coarse:w-5"
            aria-label={`Remove ${props.file.name}`}
          >
            <PhosphorIcon name="x" class="h-3 w-3" />
          </button>
        )}
      </Show>
    </span>
  );
}

export function PromptFileChips(props: {
  files: PromptFile[];
  onRemove?: (file: PromptFile) => void;
  class?: string;
}) {
  return (
    <div class={["flex flex-wrap gap-1.5", props.class ?? ""].join(" ")}>
      <For each={props.files}>{(file) => <PromptFileChip file={file} onRemove={props.onRemove} />}</For>
    </div>
  );
}
