import { Show, createMemo } from "solid-js";
import { AgentIcon } from "../../components/AgentIcon";
import { FilterSelect } from "../../components/FilterSelect";
import type { SessionConfigOptionInfo, SessionSummary } from "../../daemon/generated/protocol";
import { modeDot, modeName, modeOption } from "../../lib/agent-modes";
import { sessionModel } from "./SessionInfo";
import type { SessionControls } from "./useSessionControls";

function choices(option: SessionConfigOptionInfo | null) {
  return option?.options ?? [];
}

/** The mode, model and effort chips shown inside the expanded composer. */
export function ComposerControls(props: {
  session: SessionSummary;
  controls: SessionControls;
  model: ReturnType<typeof sessionModel>;
  onSelectOpenChange?: (open: boolean) => void;
}) {
  const mode = createMemo(() => props.controls.mode() ?? modeOption(props.session.config_options));
  const busyId = () => props.controls.configBusyId();
  const disabled = () => busyId() !== null || props.session.status === "exited";
  const fallbackMode = () => props.session.mode || null;

  return (
    <div data-composer-controls="" class="no-scrollbar flex min-w-0 items-center gap-1.5 overflow-x-auto">
      <Show when={mode() || fallbackMode()}>
        <FilterSelect
          kind="mode"
          label="permission mode"
          value={mode()?.current_value ?? fallbackMode() ?? ""}
          options={choices(mode())}
          fallback={modeName(choices(mode()), mode()?.current_value ?? fallbackMode())}
          disabled={disabled()}
          busy={busyId() !== null && busyId() === mode()?.id}
          icon={
            <span
              class={`h-1.5 w-1.5 shrink-0 rounded-full ${modeDot(mode()?.current_value ?? fallbackMode())}`}
              aria-hidden="true"
            />
          }
          onChange={(value) => props.controls.setMode(value)}
          onOpenChange={props.onSelectOpenChange}
        />
      </Show>

      <Show when={props.model.model() || props.model.modelName() || props.model.modelId()}>
        <FilterSelect
          kind="model"
          label="model"
          value={props.model.model()?.current_value ?? props.model.modelId() ?? ""}
          options={choices(props.model.model())}
          fallback={props.model.modelName()}
          disabled={disabled()}
          busy={busyId() !== null && busyId() === props.model.model()?.id}
          icon={<AgentIcon agent={props.session.agent} class="h-4 w-4 lg:h-3.5 lg:w-3.5" />}
          fill
          inferProviderFromSlash
          onChange={(value) => {
            const option = props.model.model();
            if (option) void props.controls.selectConfig(option.id, value);
          }}
          onOpenChange={props.onSelectOpenChange}
        />
      </Show>

      <Show when={props.model.effort() || props.model.effortName()}>
        <FilterSelect
          kind="effort"
          label="effort"
          value={props.model.effort()?.current_value ?? props.session.effort ?? ""}
          options={choices(props.model.effort())}
          fallback={props.model.effortName()}
          disabled={disabled()}
          busy={busyId() !== null && busyId() === props.model.effort()?.id}
          onChange={(value) => {
            const option = props.model.effort();
            if (option) void props.controls.selectConfig(option.id, value);
          }}
          onOpenChange={props.onSelectOpenChange}
        />
      </Show>
    </div>
  );
}
