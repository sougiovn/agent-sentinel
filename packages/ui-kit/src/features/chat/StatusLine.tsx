import { Menu, MenuContent, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "@ui-sdk/solid";
import { Show, createMemo, createSignal, type Accessor } from "solid-js";
import { useToasts } from "../../app/toasts";
import { useDaemon } from "../../daemon/context";
import type { PermissionMode, SessionConfigOptionInfo, SessionSummary } from "../../daemon/generated/protocol";
import { upsertSession } from "../../daemon/state";
import { contextUsagePercent, permissionModeLabel } from "../../lib/format";

export const PERMISSION_MODES: PermissionMode[] = ["ask", "auto_edit", "auto_all"];

export function nextPermissionMode(mode: PermissionMode): PermissionMode {
  return PERMISSION_MODES[(PERMISSION_MODES.indexOf(mode) + 1) % PERMISSION_MODES.length]!;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Changing a session's permission mode and its ACP config options (model, thinking level). */
export function useSessionControls(session: Accessor<SessionSummary>) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [modeBusy, setModeBusy] = createSignal(false);
  const [configBusyId, setConfigBusyId] = createSignal<string | null>(null);

  async function setMode(mode: PermissionMode) {
    const s = session();
    if (modeBusy() || s.permission_mode === mode || s.status === "exited") return;
    setModeBusy(true);
    try {
      await daemon.api.setPermissionMode(s.id, { permission_mode: mode });
      // The endpoint only answers ok; `session_updated` follows, but a quick second Shift+Tab
      // should cycle from the mode just set.
      daemon.update((d) => {
        const row = d.sessions.find((x) => x.id === s.id);
        if (row) row.permission_mode = mode;
      });
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setModeBusy(false);
    }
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
    modeBusy,
    setMode,
    cycleMode: () => setMode(nextPermissionMode(session().permission_mode)),
    configBusyId,
    selectConfig,
  };
}

export type SessionControls = ReturnType<typeof useSessionControls>;

const MODE_CHIP: Record<PermissionMode, string> = {
  ask: "bg-accent text-foreground",
  auto_edit: "bg-sky-500/20 text-sky-300",
  auto_all: "bg-amber-500/20 text-amber-300",
};

const ITEM_CLS = "text-muted-foreground hover:bg-accent/60 hover:text-foreground disabled:opacity-50";

function ConfigMenu(props: {
  kind: "model" | "effort";
  option: SessionConfigOptionInfo | null;
  /** What to show when the agent offers no choices. */
  fallbackName: string | null;
  controls: SessionControls;
}) {
  const name = () => {
    const opt = props.option;
    return (opt && (opt.options.find((c) => c.value === opt.current_value)?.name || opt.current_value)) ?? props.fallbackName;
  };
  const label = () => (props.kind === "model" ? name() : `effort: ${name()}`);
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
              aria-label={props.kind === "model" ? `Model: ${name()}` : `Effort: ${name()}`}
              class={`flex min-w-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 ${ITEM_CLS}`}
            >
              <span class="truncate">{props.controls.configBusyId() === opt().id ? "Switching…" : label()}</span>
              <span aria-hidden="true">▾</span>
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
                      <span class="shrink-0 font-bold text-emerald-400">✓</span>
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
 * The line under the prompt box on wide screens, like Claude Code's status line: permission
 * mode (click or Shift+Tab in the box cycles it), model and thinking level, context used.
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
  const mode = () => props.session.permission_mode;
  return (
    <div data-composer-status-line="" class="flex min-w-0 items-center gap-1 pt-1.5 font-mono text-[11px] text-muted-foreground">
      <button
        type="button"
        data-composer-mode={mode()}
        disabled={props.controls.modeBusy() || props.session.status === "exited"}
        onClick={() => void props.controls.cycleMode()}
        aria-label={`Permission mode: ${permissionModeLabel(mode())}. Click or press Shift+Tab to change.`}
        title="Click or Shift+Tab to cycle: ask → auto_edit → auto_all"
        class={`shrink-0 cursor-pointer rounded px-1.5 py-0.5 font-semibold transition-colors disabled:opacity-50 ${MODE_CHIP[mode()]}`}
      >
        ⏵⏵ {mode()}
      </button>
      <span class="shrink-0 opacity-70">shift+tab</span>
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
