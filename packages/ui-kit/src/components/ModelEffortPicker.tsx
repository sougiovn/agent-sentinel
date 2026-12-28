import { For, Show, createMemo } from "solid-js";
import { useDaemon } from "../daemon/context";
import type { AgentKind } from "../daemon/generated/protocol";
import { catalogFor, choicesWithCurrent, effortChoices, findChoice } from "../lib/agent-catalog";
import { groupSelectOptions } from "../lib/select-groups";
import { LeashLoader } from "./LeashLoader";
import { INPUT_CLS } from "./primitives";

const LABEL_CLS = "mb-1.5 block text-xs font-medium text-muted-foreground";

/**
 * Model and thinking level pickers for `agent`, from the daemon's catalog. `defaultValue` is what
 * "Default" stores: "" in forms, "default" in config. Effort follows the picked model's levels,
 * and is left out when the agent offers none.
 */
export function ModelEffortPicker(props: {
  agent: AgentKind | string;
  /** Daemon host whose agent catalog to read (defaults to local). */
  hostId?: string;
  model: string;
  effort: string;
  onModel: (value: string) => void;
  onEffort: (value: string) => void;
  /** The agent's permission mode; the mode select shows only when `onMode` is given. */
  mode?: string;
  onMode?: (value: string) => void;
  /** Prefix for the select ids (`{id}-model`, `{id}-effort`, `{id}-mode`). */
  id: string;
  defaultValue?: string;
  disabled?: boolean;
  /** Grid cells instead of a two-column row, for forms that lay fields out themselves. */
  bare?: boolean;
}) {
  const daemon = useDaemon();
  const dflt = () => props.defaultValue ?? "";
  const catalog = createMemo(() => catalogFor(daemon.stateFor(props.hostId).agentCatalogs, props.agent));
  // Config stores the agent's default as "default"; forms leave the field blank.
  const isDefault = (v: string) => v.trim() === "" || v === dflt() || v.trim().toLowerCase() === "default";
  const models = createMemo(() => choicesWithCurrent(catalog().models, props.model, isDefault(props.model)));
  const groupedModels = createMemo(() => groupSelectOptions(models(), { inferProviderFromSlash: true }));
  const efforts = createMemo(() => effortChoices(catalog(), props.model));
  const effortList = createMemo(() => choicesWithCurrent(efforts(), props.effort, isDefault(props.effort)));
  const modeList = createMemo(() => choicesWithCurrent(catalog().modes, props.mode ?? "", isDefault(props.mode ?? "")));
  const selected = (list: () => ReturnType<typeof models>, v: string) =>
    isDefault(v) ? dflt() : (findChoice(list(), v)?.value ?? v);
  const defaultLabel = (value: string | null | undefined, list: () => ReturnType<typeof models>) => {
    const name = value ? findChoice(list(), value)?.name : null;
    return name ? `Default (${name})` : "Default (agent's choice)";
  };

  function pickModel(value: string) {
    props.onModel(value);
    // A level the new model doesn't offer would be dropped by the agent; reset it to the default.
    const next = effortChoices(catalog(), value);
    if (!isDefault(props.effort) && !findChoice(next, props.effort)) props.onEffort(dflt());
  }

  const hint = () => {
    const c = catalog();
    if (c.models.length > 0) return null;
    return c.probing ? "Checking which models the agent offers…" : "The agent hasn't reported its models yet.";
  };

  const modelField = (
    <div>
      <label for={`${props.id}-model`} class={LABEL_CLS}>
        Model
      </label>
      <select
        id={`${props.id}-model`}
        data-model-picker={props.agent}
        value={selected(models, props.model)}
        disabled={props.disabled}
        onChange={(e) => pickModel(e.currentTarget.value)}
        class={INPUT_CLS}
      >
        <option value={dflt()}>{defaultLabel(catalog().default_model, models)}</option>
        <Show
          when={groupedModels().grouped}
          fallback={
            <For each={models()} keyed={(c) => c.value}>
              {(c) => <option value={c().value}>{c().name}</option>}
            </For>
          }
        >
          <For each={groupedModels().groups}>
            {(group) => (
              <optgroup label={group.label ?? "Other"}>
                <For each={group.options} keyed={(c) => c.value}>
                  {(c) => <option value={c().value}>{c().name}</option>}
                </For>
              </optgroup>
            )}
          </For>
        </Show>
      </select>
      <Show when={hint()}>
        {(h) => (
          <p class="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <Show when={catalog().probing && catalog().models.length === 0}>
              <LeashLoader class="h-4 w-4" />
            </Show>
            <span>{h()}</span>
          </p>
        )}
      </Show>
    </div>
  );
  const effortField = (
    <Show when={effortList().length > 0}>
      <div>
        <label for={`${props.id}-effort`} class={LABEL_CLS}>
          Effort
        </label>
        <select
          id={`${props.id}-effort`}
          data-effort-picker={props.agent}
          value={selected(effortList, props.effort)}
          disabled={props.disabled}
          onChange={(e) => props.onEffort(e.currentTarget.value)}
          class={INPUT_CLS}
        >
          <option value={dflt()}>{defaultLabel(catalog().default_effort, effortList)}</option>
          <For each={effortList()} keyed={(c) => c.value}>
            {(c) => <option value={c().value}>{c().name}</option>}
          </For>
        </select>
      </div>
    </Show>
  );

  // Agents without modes (none reported) leave it out: they ask for every tool.
  const modeField = (
    <Show when={props.onMode && modeList().length > 0}>
      <div>
        <label for={`${props.id}-mode`} class={LABEL_CLS}>
          Permission mode
        </label>
        <select
          id={`${props.id}-mode`}
          data-mode-picker={props.agent}
          value={selected(modeList, props.mode ?? "")}
          disabled={props.disabled}
          onChange={(e) => props.onMode?.(e.currentTarget.value)}
          class={INPUT_CLS}
        >
          <option value={dflt()}>{defaultLabel(catalog().default_mode, modeList)}</option>
          <For each={modeList()} keyed={(c) => c.value}>
            {(c) => <option value={c().value}>{c().name}</option>}
          </For>
        </select>
      </div>
    </Show>
  );

  return (
    <Show when={!props.bare} fallback={<>{modelField}{effortField}{modeField}</>}>
      <div class="grid gap-3 sm:grid-cols-2">
        {modelField}
        {effortField}
        {modeField}
      </div>
    </Show>
  );
}
