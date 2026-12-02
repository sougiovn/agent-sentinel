import { For, Match, Show, Switch, createEffect, createSignal } from "solid-js";
import { ModelEffortPicker } from "../../components/ModelEffortPicker";
import { INPUT_CLS, TEXTAREA_CLS } from "../../components/primitives";
import { joinListInput, splitListInput } from "../../lib/format";
import type { ConfigField } from "./fields";

/**
 * A text box over a value that is formatted for display (a list, a number). While it has focus
 * it keeps what was typed, so "a," isn't reformatted to "a" under the cursor.
 */
function DraftInput(props: {
  value: string;
  onCommit: (text: string) => void;
  type?: "text" | "number";
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  mono?: boolean;
  invalid?: boolean;
  name: string;
  id: string;
}) {
  const [text, setText] = createSignal(props.value);
  let focused = false;
  createEffect(
    () => props.value,
    (v) => {
      if (!focused) setText(v);
    },
  );
  return (
    <input
      type={props.type ?? "text"}
      id={props.id}
      name={props.name}
      value={text()}
      min={props.min}
      max={props.max}
      step={props.step}
      placeholder={props.placeholder}
      aria-invalid={props.invalid ? "true" : undefined}
      onFocus={() => (focused = true)}
      onBlur={() => {
        focused = false;
        setText(props.value);
      }}
      onInput={(e) => {
        setText(e.currentTarget.value);
        props.onCommit(e.currentTarget.value);
      }}
      autocapitalize="off"
      autocorrect="off"
      spellcheck={false}
      class={[INPUT_CLS, props.mono ? "font-mono" : "", props.invalid ? "border-red-500/70 focus:ring-red-500/70" : ""].join(" ")}
    />
  );
}

/** One `SentinelConfig` field, edited in the form its kind calls for. */
export function ConfigFieldInput(props: {
  field: ConfigField;
  value: unknown;
  error?: string | null;
  onChange: (value: unknown) => void;
  /** Reads and writes another path, for fields that edit a pair (`modelEffort`). */
  valueOf?: (path: string) => unknown;
  onChangePath?: (path: string, value: unknown) => void;
}) {
  const f = () => props.field;
  const id = () => `cfg-${f().path.replace(/\./g, "-")}`;
  const invalid = () => Boolean(props.error);

  const Label = () => (
    <label for={id()} class="mb-1 block text-[11px] font-medium text-muted-foreground pointer-coarse:text-xs">
      {f().label}
    </label>
  );

  return (
    <div data-config-field={f().path} class={f().wide ? "sm:col-span-2 lg:col-span-3" : ""}>
      <Switch>
        <Match when={f().kind === "bool"}>
          <label class="flex min-h-9 cursor-pointer items-center gap-2 text-xs text-foreground pointer-coarse:text-sm">
            <input
              id={id()}
              type="checkbox"
              name={f().path}
              checked={Boolean(props.value)}
              onChange={(e) => props.onChange(e.currentTarget.checked)}
              class="h-4 w-4 shrink-0 accent-emerald-500 pointer-coarse:h-5 pointer-coarse:w-5"
            />
            {f().label}
          </label>
        </Match>
        <Match when={f().kind === "select"}>
          <Label />
          <select
            id={id()}
            name={f().path}
            value={String(props.value ?? "")}
            onChange={(e) => props.onChange(e.currentTarget.value)}
            class={INPUT_CLS}
          >
            <For each={f().options ?? []}>{(o) => <option value={o.value}>{o.label}</option>}</For>
            <Show when={!(f().options ?? []).some((o) => o.value === props.value)}>
              <option value={String(props.value ?? "")}>{String(props.value ?? "")}</option>
            </Show>
          </select>
        </Match>
        <Match when={f().kind === "textarea"}>
          <Label />
          <textarea
            id={id()}
            name={f().path}
            rows={6}
            value={String(props.value ?? "")}
            onInput={(e) => props.onChange(e.currentTarget.value)}
            class={`${TEXTAREA_CLS} font-mono`}
          />
        </Match>
        <Match when={f().kind === "events"}>
          <span class="mb-1 block text-[11px] font-medium text-muted-foreground">{f().label}</span>
          <div class="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
            <For each={Object.keys((props.value as Record<string, boolean>) ?? {}).sort()}>
              {(key) => (
                <label class="flex min-h-8 cursor-pointer items-center gap-1.5 font-mono text-[11px] text-foreground">
                  <input
                    type="checkbox"
                    name={`${f().path}.${key}`}
                    checked={Boolean((props.value as Record<string, boolean>)[key])}
                    onChange={(e) => props.onChange({ ...(props.value as Record<string, boolean>), [key]: e.currentTarget.checked })}
                    class="h-4 w-4 shrink-0 accent-emerald-500"
                  />
                  {key}
                </label>
              )}
            </For>
          </div>
        </Match>
        <Match when={f().kind === "number"}>
          <Label />
          <DraftInput
            id={id()}
            name={f().path}
            type="number"
            value={String(props.value ?? "")}
            min={f().min}
            max={f().max}
            step={f().step}
            mono
            invalid={invalid()}
            onCommit={(text) => {
              const n = Number(text);
              if (text.trim() !== "" && Number.isFinite(n)) props.onChange(n);
            }}
          />
        </Match>
        <Match when={f().kind === "list" || f().kind === "optionalList"}>
          <Label />
          <DraftInput
            id={id()}
            name={f().path}
            value={joinListInput((props.value as string[] | null | undefined) ?? [])}
            placeholder={f().placeholder}
            mono={f().mono}
            invalid={invalid()}
            onCommit={(text) => {
              const list = splitListInput(text);
              props.onChange(f().kind === "optionalList" && list.length === 0 ? null : list);
            }}
          />
        </Match>
        <Match when={f().kind === "modelEffort"}>
          <div class="mb-1 text-[11px] font-medium text-muted-foreground pointer-coarse:text-xs">{f().label}</div>
          <ModelEffortPicker
            id={id()}
            agent={f().agent ?? "claude"}
            defaultValue="default"
            model={String(props.value ?? "")}
            effort={String(props.valueOf?.(f().effortPath ?? "") ?? "")}
            onModel={(v) => props.onChange(v)}
            onEffort={(v) => f().effortPath && props.onChangePath?.(f().effortPath!, v)}
            mode={f().modePath ? String(props.valueOf?.(f().modePath!) ?? "") : undefined}
            onMode={f().modePath ? (v) => props.onChangePath?.(f().modePath!, v) : undefined}
          />
        </Match>
        <Match when={f().kind === "text"}>
          <Label />
          <DraftInput
            id={id()}
            name={f().path}
            value={String(props.value ?? "")}
            placeholder={f().placeholder}
            mono={f().mono}
            invalid={invalid()}
            onCommit={(text) => props.onChange(text)}
          />
        </Match>
      </Switch>
      <Show when={f().hint}>{(hint) => <p class="mt-1 text-[11px] text-muted-foreground">{hint()}</p>}</Show>
      <Show when={props.error}>
        {(err) => (
          <p data-field-error={f().path} role="alert" class="mt-1 text-[11px] text-red-300">
            {err()}
          </p>
        )}
      </Show>
    </div>
  );
}
