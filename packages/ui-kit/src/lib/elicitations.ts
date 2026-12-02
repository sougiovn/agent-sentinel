/** Shared parsing for ACP form elicitations (the `question` tool and any other flat form). */

export interface ElicitationOption {
  value: string;
  label: string;
  description?: string;
}

export interface OptionSchema {
  const: string;
  title?: string;
  description?: string;
}

export interface FieldSchema {
  type?: "string" | "number" | "integer" | "boolean" | "array";
  title?: string;
  description?: string;
  default?: unknown;
  oneOf?: OptionSchema[];
  items?: { anyOf?: OptionSchema[] };
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
}

export interface FormSchema {
  type?: string;
  properties?: Record<string, FieldSchema>;
  required?: string[];
}

export interface ElicitationField {
  key: string;
  schema: FieldSchema;
}

export interface ElicitationStep extends ElicitationField {
  customKey?: string;
  custom?: FieldSchema;
}

export interface ElicitationAnswer {
  question: string;
  description?: string;
  answer: string;
}

export function elicitationFields(schema: unknown): ElicitationField[] {
  const properties = (schema as FormSchema | null | undefined)?.properties;
  if (!properties || typeof properties !== "object") return [];
  return Object.entries(properties).map(([key, field]) => ({ key, schema: field }));
}

/**
 * ACP flattens every question into one object schema. OpenCode names them `q0`/`q1`/… and puts a
 * free-text alternative in `<name>_custom`; group that companion into the same step so a wizard can
 * show one question at a time.
 */
export function elicitationSteps(schema: unknown): ElicitationStep[] {
  const properties = (schema as FormSchema | null | undefined)?.properties;
  if (!properties || typeof properties !== "object") return [];
  const keys = Object.keys(properties);
  const used = new Set<string>();
  const out: ElicitationStep[] = [];
  for (const key of keys) {
    if (used.has(key) || key.endsWith("_custom")) continue;
    const customKey = `${key}_custom`;
    const custom = properties[customKey];
    out.push({
      key,
      schema: properties[key]!,
      customKey: custom ? customKey : undefined,
      custom,
    });
    used.add(key);
    if (custom) used.add(customKey);
  }
  // An orphan `_custom` field with no base gets its own step.
  for (const key of keys) {
    if (!used.has(key)) out.push({ key, schema: properties[key]! });
  }
  return out;
}

export function elicitationRequired(schema: unknown): Set<string> {
  const required = (schema as FormSchema | null | undefined)?.required;
  return new Set(Array.isArray(required) ? required : []);
}

export function elicitationLabel(step: ElicitationStep): string {
  return step.schema.title?.trim() || step.key;
}

export function elicitationDescription(step: ElicitationStep): string | undefined {
  return step.schema.description?.trim() || undefined;
}

export function elicitationOptions(step: ElicitationStep): ElicitationOption[] {
  const options =
    step.schema.type === "array" ? (step.schema.items?.anyOf ?? []) : (step.schema.oneOf ?? []);
  return options.map((option) => ({
    value: option.const,
    label: option.title?.trim() || option.const,
    description: option.description?.trim(),
  }));
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function optionLabel(step: ElicitationStep, value: string): string {
  return elicitationOptions(step).find((option) => option.value === value)?.label ?? value;
}

function answerText(step: ElicitationStep, base: unknown, custom: unknown): string {
  const customText = typeof custom === "string" ? custom.trim() : "";
  if (step.schema.type === "array") {
    const values = Array.isArray(base)
      ? base.filter((value): value is string => typeof value === "string").map((value) => optionLabel(step, value))
      : [];
    if (customText) values.push(customText);
    return values.length > 0 ? values.join(", ") : "—";
  }
  if (customText) return customText;
  if (typeof base === "boolean") return base ? "Yes" : "No";
  if (typeof base === "number") return Number.isFinite(base) ? String(base) : "—";
  if (typeof base === "string" && base.trim().length > 0) {
    return elicitationOptions(step).length > 0 ? optionLabel(step, base) : base;
  }
  return "—";
}

/** The questions and the answers kept on a resolved timeline item, in display order. */
export function elicitationAnswers(item: {
  requested_schema: unknown;
  resolved_content?: unknown;
}): ElicitationAnswer[] {
  const content = objectValue(item.resolved_content);
  return elicitationSteps(item.requested_schema).map((step) => ({
    question: elicitationLabel(step),
    description: elicitationDescription(step),
    answer: answerText(step, content[step.key], step.customKey ? content[step.customKey] : undefined),
  }));
}

/** A compact title for the timeline row: "Environment +2". */
export function elicitationHeadline(item: { requested_schema: unknown }): string {
  const steps = elicitationSteps(item.requested_schema);
  if (steps.length === 0) return "Question";
  const first = elicitationLabel(steps[0]!);
  return steps.length > 1 ? `${first} +${steps.length - 1}` : first;
}
