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
  _meta?: Record<string, unknown> | null;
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
  /** The option to submit when the answer is typed in the custom field (Codex's "None of the above"). */
  otherValue?: string;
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

const COMPANION_SUFFIXES = ["_custom", "_note", "_other"];
const CODEX_OTHER_OPTION = "None of the above";
/** The daemon stores this in place of a secret answer. */
const SECRET_MASK = "••••••";

function codexMeta(field: FieldSchema | undefined): Record<string, unknown> | undefined {
  const codex = field?._meta?.codex;
  return codex && typeof codex === "object" ? (codex as Record<string, unknown>) : undefined;
}

/** Codex links its note field explicitly; the key gets a numeric suffix when `<id>_note` is taken. */
function linkedQuestion(key: string, field: FieldSchema, properties: Record<string, FieldSchema>): string | undefined {
  const linked = codexMeta(field)?.questionId;
  return typeof linked === "string" && linked !== key && linked in properties ? linked : undefined;
}

function suffixedQuestion(key: string, properties: Record<string, FieldSchema>): string | undefined {
  for (const suffix of COMPANION_SUFFIXES) {
    if (!key.endsWith(suffix)) continue;
    const base = key.slice(0, -suffix.length);
    if (base in properties) return base;
  }
  return undefined;
}

/** Maps each question to its free-text companion field. Explicit links win over key suffixes. */
function companionFields(properties: Record<string, FieldSchema>): Map<string, string> {
  const companions = new Map<string, string>();
  const claimed = new Set<string>();
  const link = (base: string, key: string) => {
    if (companions.has(base) || claimed.has(key) || claimed.has(base)) return;
    companions.set(base, key);
    claimed.add(key);
  };
  for (const [key, field] of Object.entries(properties)) {
    const base = linkedQuestion(key, field, properties);
    if (base) link(base, key);
  }
  for (const key of Object.keys(properties)) {
    const base = suffixedQuestion(key, properties);
    if (base && !companions.has(key)) link(base, key);
  }
  return companions;
}

/**
 * ACP flattens every question into one object schema, with a free-text alternative next to some of
 * them: OpenCode (`q0`) and Claude (`question_0`) use `<name>_custom`, Antigravity (`q1`) uses
 * `<name>_other`, and Codex uses `<id>_note` plus a "None of the above" option. Group each companion
 * into its question's step so a wizard can show one question at a time.
 */
export function elicitationSteps(schema: unknown): ElicitationStep[] {
  const properties = (schema as FormSchema | null | undefined)?.properties;
  if (!properties || typeof properties !== "object") return [];
  const companions = companionFields(properties);
  const grouped = new Set(companions.values());
  const out: ElicitationStep[] = [];
  for (const [key, field] of Object.entries(properties)) {
    if (grouped.has(key)) continue;
    const customKey = companions.get(key);
    const otherValue =
      customKey && field.oneOf?.some((option) => option.const === CODEX_OTHER_OPTION) ? CODEX_OTHER_OPTION : undefined;
    out.push({
      key,
      schema: field,
      customKey,
      custom: customKey ? properties[customKey] : undefined,
      otherValue,
    });
  }
  return out;
}

/** Time left before the agent withdraws a question, as `m:ss` (`h:mm:ss` past an hour). */
export function formatCountdown(remainingMs: number): string {
  const total = Math.max(0, Math.ceil(remainingMs / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

/** Codex marks answers like passwords or tokens as secret. */
export function elicitationSecret(step: ElicitationStep): boolean {
  return codexMeta(step.schema)?.isSecret === true;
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
  // The wizard's own Other choice stands in for the agent's "None of the above".
  return options
    .filter((option) => option.const !== step.otherValue)
    .map((option) => {
      const label = option.title?.trim() || option.const;
      const description = option.description?.trim();
      // Claude often repeats the label as the description.
      return { value: option.const, label, description: description && description !== label ? description : undefined };
    });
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
  if (elicitationSecret(step)) return base === undefined || base === "" ? "—" : SECRET_MASK;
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
