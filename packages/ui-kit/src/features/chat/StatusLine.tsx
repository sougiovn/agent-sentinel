import { Menu, MenuContent, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "@ui-sdk/solid";
import { Show, createMemo, createSignal, type Accessor } from "solid-js";
import { useToasts } from "../../app/toasts";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { useDaemon } from "../../daemon/context";
import type { SessionConfigOptionInfo, SessionSummary } from "../../daemon/generated/protocol";
import { upsertSession } from "../../daemon/state";
import { modeName, modeOption, modeTone, nextMode } from "../../lib/agent-modes";
import { contextUsagePercent } from "../../lib/format";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Changing a session's ACP config options: the agent's permission mode, model, thinking level. */
export function useSessionControls(session: Accessor<SessionSummary>) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [configBusyId, setConfigBusyId] = createSignal<string | null>(null);
  const mode = createMemo(() => modeOption(session().config_options));

  function setMode(value: string) {
    const opt = mode();
    if (!opt || opt.current_value === value || session().status === "exited") return;
    void selectConfig(opt.id, value);
  }

  async function selectConfig(configId: string, value: string): Promise<boolean> {
    if (configBusyId()) return false;
    setConfigBusyId(configId);
    try {
      const updated = await daemon.api.setSessionConfigOption(session().id, { config_id: configId, value });
      daemon.update((d) => upsertSession(d, updated));
      return true;
    } catch (err) {
      toasts.error(message(err));
      return false;
    } finally {
      setConfigBusyId(null);
    }
  }

  return {
    /** The agent's permission-mode option; null when the agent has no modes. */
    mode,
    modeBusy: () => configBusyId() !== null && configBusyId() === mode()?.id,
    setMode,
    /** Moves to the next mode, as Shift+Tab does in Claude Code (never into bypassPermissions). */
    cycleMode() {
      const opt = mode();
      const next = opt ? nextMode(opt.options, opt.current_value) : null;
      if (next) setMode(next);
    },
    configBusyId,
    selectConfig,
  };
}

export type SessionControls = ReturnType<typeof useSessionControls>;

const ITEM_CLS = "text-muted-foreground hover:bg-accent/60 hover:text-foreground disabled:opacity-50";

function ConfigMenu(props: {
  kind: "model" | "effort" | "mode";
  option: SessionConfigOptionInfo | null;
  /** What to show when the agent offers no choices. */
  fallbackName: string | null;
  controls: SessionControls;
}) {
  const name = () => {
    const opt = props.option;
    return (opt && (opt.options.find((c) => c.value === opt.current_value)?.name || opt.current_value)) ?? props.fallbackName;
  };
  const label = () => (props.kind === "model" ? name() : props.kind === "effort" ? `effort: ${name()}` : null);
  const aria = () => (props.kind === "model" ? `Model: ${name()}` : props.kind === "effort" ? `Effort: ${name()}` : "All permission modes");
  return (
    <Show when={name()}>
      <Show
        when={(props.option?.options.length ?? 0) > 1 ? props.option : null}
        fallback={
          <span data-status-line-item={props.kind} class="truncate px-1.5 py-0.5">
            {label()}
          </span>
        }
      >
        {(opt) => (
          <Menu>
            <MenuTrigger
              data-status-line-item={props.kind}
              disabled={props.controls.configBusyId() !== null}
              aria-label={aria()}
              class={`flex min-w-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 ${ITEM_CLS}`}
            >
              <Show when={label()}>
                {(l) => <span class="truncate">{props.controls.configBusyId() === opt().id ? "Switching…" : l()}</span>}
              </Show>
              <PhosphorIcon name="caret-down" class="h-3 w-3" />
            </MenuTrigger>
            <MenuContent
              side="top"
              align="start"
              sideOffset={6}
              data-status-line-menu={props.kind}
              class="z-50 max-h-80 min-w-48 overflow-y-auto rounded-xl border border-border bg-card p-1 text-xs shadow-xl outline-none"
            >
              <MenuRadioGroup
                value={opt().current_value}
                onValueChange={(value) => {
                  if (value !== opt().current_value) void props.controls.selectConfig(opt().id, value);
                }}
              >
                {opt().options.map((choice) => (
                  <MenuRadioItem
                    value={choice.value}
                    label={choice.name}
                    data-status-line-option={choice.value}
                    class="flex cursor-pointer items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-foreground outline-none data-[highlighted]:bg-accent"
                  >
                    <span class="min-w-0">
                      <span class="block truncate font-medium">{choice.name}</span>
                      <Show when={choice.description}>
                        {(desc) => <span class="block truncate text-[10px] text-muted-foreground">{desc()}</span>}
                      </Show>
                    </span>
                    <Show when={choice.value === opt().current_value}>
                      <PhosphorIcon name="check" class="h-4 w-4 shrink-0 text-emerald-400" />
                    </Show>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuContent>
          </Menu>
        )}
      </Show>
    </Show>
  );
}

/**
 * The line under the prompt box on wide screens, like Claude Code's status line: the agent's
 * permission mode (click or Shift+Tab in the box cycles it, the menu lists them all), model and
 * thinking level, context used.
 */
export function ComposerStatusLine(props: {
  session: SessionSummary;
  controls: SessionControls;
  model: SessionConfigOptionInfo | null;
  modelName: string | null;
  effort: SessionConfigOptionInfo | null;
  effortName: string | null;
}) {
  const percent = createMemo(() => contextUsagePercent(props.session.usage));
  return (
    <div data-composer-status-line="" class="flex min-w-0 items-center gap-1 pt-1.5 font-mono text-[11px] text-muted-foreground">
      <Show when={props.controls.mode()}>
        {(opt) => (
          <>
            <button
              type="button"
              data-composer-mode={opt().current_value}
              disabled={props.controls.configBusyId() !== null || props.session.status === "exited"}
              onClick={() => props.controls.cycleMode()}
              aria-label={`Permission mode: ${modeName(opt().options, opt().current_value)}. Click or press Shift+Tab for the next one.`}
              title="Click or Shift+Tab for the next mode"
              class={`shrink-0 cursor-pointer rounded px-1.5 py-0.5 font-semibold transition-colors disabled:opacity-50 ${modeTone(opt().current_value)}`}
            >
              <PhosphorIcon name="fast-forward" class="mr-0.5 inline h-3 w-3" /> {modeName(opt().options, opt().current_value)}
            </button>
            <ConfigMenu kind="mode" option={opt()} fallbackName={null} controls={props.controls} />
            <span class="shrink-0 opacity-70">shift+tab</span>
          </>
        )}
      </Show>
      <span class="min-w-0 flex-1" />
      <ConfigMenu kind="model" option={props.model} fallbackName={props.modelName} controls={props.controls} />
      <ConfigMenu kind="effort" option={props.effort} fallbackName={props.effortName} controls={props.controls} />
      <Show when={percent() !== null}>
        <span data-status-line-item="context" class="shrink-0 px-1.5 py-0.5" title="Context window used">
          {Math.round(percent() ?? 0)}% ctx
        </span>
      </Show>
    </div>
  );
}
