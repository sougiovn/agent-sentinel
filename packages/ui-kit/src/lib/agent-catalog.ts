import type { AgentKind, AgentModelCatalog, SessionConfigChoice } from "../daemon/generated/protocol";

/** The catalog for `agent`, or an empty one while the daemon hasn't sent it. */
export function catalogFor(catalogs: AgentModelCatalog[], agent: AgentKind | string): AgentModelCatalog {
  return (
    catalogs.find((c) => c.agent === agent) ?? {
      agent: agent as AgentKind,
      models: [],
      default_model: null,
      efforts_by_model: {},
      efforts: [],
      default_effort: null,
      modes: [],
      default_mode: null,
      source: "none",
      updated_at_ms: null,
      probing: false,
    }
  );
}

/** The choice `value` names, by value or display name (the daemon accepts either), any case. */
export function findChoice(choices: SessionConfigChoice[], value: string): SessionConfigChoice | null {
  const v = value.trim().toLowerCase();
  if (!v) return null;
  return choices.find((c) => c.value.toLowerCase() === v || c.name.toLowerCase() === v) ?? null;
}

/** The thinking levels offered with `model` (blank or unknown: the agent's default model). */
export function effortChoices(catalog: AgentModelCatalog, model: string): SessionConfigChoice[] {
  const picked = findChoice(catalog.models, model)?.value ?? catalog.default_model ?? "";
  return catalog.efforts_by_model[picked] ?? catalog.efforts;
}

/** The choices to list for `current`: the catalog's, plus `current` itself when it isn't one of them. */
export function choicesWithCurrent(choices: SessionConfigChoice[], current: string, isDefault: boolean): SessionConfigChoice[] {
  if (isDefault || findChoice(choices, current)) return choices;
  return [...choices, { value: current, name: `${current} (not offered now)` }];
}
