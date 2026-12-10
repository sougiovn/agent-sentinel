import { For, Show } from "solid-js";
import type { AgentCommandInfo } from "../../daemon/generated/protocol";

/**
 * The commands (skills included) the session's agent advertised, shown above the composer while
 * the message starts with `/`. Purely presentational; Composer owns the query and selection.
 */
export function SlashCommandMenu(props: {
  commands: AgentCommandInfo[];
  query: string;
  active: number;
  loading?: boolean;
  failed?: boolean;
  /** The typed token is mid-message; picking moves the command to the front. */
  movesToStart?: boolean;
  onPick: (command: AgentCommandInfo) => void;
  onHover: (index: number) => void;
}) {
  return (
    <div
      data-slash-commands=""
      class="absolute bottom-full left-0 right-0 z-30 mb-2 overflow-hidden rounded-2xl border border-border bg-popover shadow-2xl"
    >
      <Show when={props.movesToStart}>
        <div class="border-b border-amber-500/20 bg-amber-500/10 px-3 py-1.5 text-[10px] font-medium text-amber-300">
          This command will move to the start of your message.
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
        <span>
          {props.movesToStart
            ? "↑↓ navigate · ↵ insert at the start · esc close"
            : "↑↓ navigate · ↵ insert · esc close"}
        </span>
        <span>{props.commands.length} commands</span>
      </div>
    </div>
  );
}
