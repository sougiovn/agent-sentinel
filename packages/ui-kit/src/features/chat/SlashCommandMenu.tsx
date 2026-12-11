import { For, Show } from "solid-js";
import type { AgentCommandInfo } from "../../daemon/generated/protocol";

/**
 * The commands and skills the session's agent advertised, shown above the composer while a
 * `/` token is at the caret. Purely presentational; Composer owns the query and selection.
 */
export function SlashCommandMenu(props: {
  commands: AgentCommandInfo[];
  query: string;
  active: number;
  loading?: boolean;
  failed?: boolean;
  /** The token is mid-message; skills stay there, commands move to the front. */
  midText?: boolean;
  onPick: (command: AgentCommandInfo) => void;
  onHover: (index: number) => void;
}) {
  return (
    <div
      data-slash-commands=""
      class="absolute bottom-full left-0 right-0 z-30 mb-2 overflow-hidden rounded-2xl border border-border bg-popover shadow-2xl"
    >
      <Show when={props.midText}>
        <div class="border-b border-sky-500/20 bg-sky-500/10 px-3 py-1.5 text-[10px] font-medium text-sky-300">
          Skills insert here; commands move to the start.
        </div>
      </Show>
      <div
        id="slash-command-menu"
        role="listbox"
        aria-label="Agent commands"
        class="max-h-64 overflow-y-auto overscroll-contain p-1.5 pointer-coarse:max-h-[45vh]"
      >
        <Show
          when={props.commands.length > 0}
          fallback={
            <div class="px-3 py-3 text-center text-xs text-muted-foreground">
              {props.loading
                ? "Loading commands…"
                : props.failed
                  ? "Couldn't load the agent's commands."
                  : props.query
                    ? `No commands match "/${props.query}".`
                    : "This agent hasn't announced any commands yet."}
            </div>
          }
        >
          <For each={props.commands}>
            {(command, index) => (
              <button
                type="button"
                role="option"
                id={`slash-command-${index()}`}
                data-slash-command={command.name}
                aria-selected={props.active === index() ? "true" : "false"}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => props.onHover(index())}
                onClick={() => props.onPick(command)}
                class={[
                  "flex w-full cursor-pointer touch-manipulation items-start gap-2 rounded-xl px-2.5 py-2 text-left transition-colors pointer-coarse:py-3",
                  props.active === index() ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-muted/70",
                ].join(" ")}
              >
                <span class="min-w-0 flex-1">
                  <span class="flex min-w-0 items-baseline gap-1.5">
                    <span class="shrink-0 font-mono text-xs font-semibold text-foreground">
                      /{command.name}
                    </span>
                    <Show when={command.kind === "skill"}>
                      <span class="shrink-0 rounded border border-sky-500/30 bg-sky-500/10 px-1 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-sky-300">
                        skill
                      </span>
                    </Show>
                    <span class="truncate text-[11px] text-muted-foreground">{command.description}</span>
                  </span>
                  <Show when={command.input_hint}>
                    {(hint) => (
                      <span class="mt-0.5 block truncate font-mono text-[10px] text-muted-foreground/70">
                        {hint()}
                      </span>
                    )}
                  </Show>
                </span>
              </button>
            )}
          </For>
        </Show>
      </div>
      <div class="hidden items-center justify-between border-t border-border bg-muted/30 px-3 py-1.5 text-[10px] text-muted-foreground pointer-fine:flex">
        <span>↑↓ navigate · ↵ insert · esc close</span>
        <span>{props.commands.length} commands</span>
      </div>
    </div>
  );
}
