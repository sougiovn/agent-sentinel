import { For, Show, createMemo } from "solid-js";
import { useDaemon } from "../daemon/context";
import type { AgentKind } from "../daemon/generated/protocol";
import { catalogFor, choicesWithCurrent, effortChoices, findChoice } from "../lib/agent-catalog";
import { INPUT_CLS } from "./primitives";

const LABEL_CLS = "mb-1.5 block text-xs font-medium text-muted-foreground";

/**
 * Model and thinking level pickers for `agent`, from the daemon's catalog. `defaultValue` is what
 * "Default" stores: "" in forms, "default" in config. Effort follows the picked model's levels,
 * and is left out when the agent offers none.
 */
export function ModelEffortPicker(props: {
  agent: AgentKind | string;
  model: string;
  effort: string;
  onModel: (value: string) => void;
  onEffort: (value: string) => void;
  /** Prefix for the two select ids (`{id}-model`, `{id}-effort`). */
  id: string;
  defaultValue?: string;
  disabled?: boolean;
  /** Grid cells instead of a two-column row, for forms that lay fields out themselves. */
  bare?: boolean;
}) {
  const daemon = useDaemon();
  const dflt = () => props.defaultValue ?? "";
  const catalog = createMemo(() => catalogFor(daemon.state.agentCatalogs, props.agent));
  // Config stores the agent's default as "default"; forms leave the field blank.
  const isDefault = (v: string) => v.trim() === "" || v === dflt() || v.trim().toLowerCase() === "default";
  const models = createMemo(() => choicesWithCurrent(catalog().models, props.model, isDefault(props.model)));
  const efforts = createMemo(() => effortChoices(catalog(), props.model));
  const effortList = createMemo(() => choicesWithCurrent(efforts(), props.effort, isDefault(props.effort)));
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
        <For each={models()} keyed={(c) => c.value}>
          {(c) => <option value={c().value}>{c().name}</option>}
        </For>
      </select>
      <Show when={hint()}>{(h) => <p class="mt-1 text-[11px] text-muted-foreground">{h()}</p>}</Show>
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

  return (
    <Show when={!props.bare} fallback={<>{modelField}{effortField}</>}>
      <div class="grid gap-3 sm:grid-cols-2">
        {modelField}
        {effortField}
      </div>
    </Show>
  );
}
