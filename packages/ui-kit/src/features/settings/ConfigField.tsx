import { For, Match, Show, Switch, createEffect, createMemo, createSignal, untrack } from "solid-js";
import { AgentIcon } from "../../components/AgentIcon";
import { ModelEffortPicker } from "../../components/ModelEffortPicker";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { INPUT_CLS, TEXTAREA_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { AgentKind } from "../../daemon/generated/protocol";
import { disabledAgentsFromStatus, joinListInput, splitListInput } from "../../lib/format";
import {
  KNOWN_NOTIFICATION_EVENTS,
  validateConfigField,
  type ConfigField,
  type NotificationEventDef,
} from "./fields";

const KNOWN_EVENT_KEYS = new Set(KNOWN_NOTIFICATION_EVENTS.map((e) => e.key));

/**
 * A text/number box over a formatted value. While focused (or while showing a validation error)
 * it preserves what the user typed so formatting doesn't jump under the cursor and invalid
 * entries stay visible for correction. Commits on blur only when valid and changed.
 */
function DraftInput(props: {
  value: string;
  onDraftInput: (text: string) => void;
  onDraftBlur: (text: string, changed: boolean) => boolean;
  type?: "text" | "number";
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  mono?: boolean;
  invalid?: boolean;
  resetTick?: number;
  name: string;
  id: string;
}) {
  const [text, setText] = createSignal(untrack(() => props.value));
  let focused = false;
  let changed = false;
  let valueAtFocus = untrack(() => props.value);

  createEffect(
    () => [props.value, props.resetTick] as const,
    ([v], prev) => {
      const reset = prev !== undefined && props.resetTick !== prev[1];
      if (reset) {
        focused = false;
        changed = false;
        valueAtFocus = v;
        setText(v);
        return;
      }
      if (!focused && !props.invalid) {
        valueAtFocus = v;
        setText(v);
      }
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
      onFocus={() => {
        focused = true;
        changed = false;
        valueAtFocus = text();
      }}
      onBlur={() => {
        focused = false;
        const current = text();
        const didChange = changed || current !== valueAtFocus;
        changed = false;
        const ok = props.onDraftBlur(current, didChange);
        if (ok) {
          const next = props.value;
          valueAtFocus = next;
          setText(next);
        }
      }}
      onInput={(e) => {
        const next = e.currentTarget.value;
        changed = true;
        setText(next);
        props.onDraftInput(next);
      }}
      autocapitalize="off"
      autocorrect="off"
      spellcheck={false}
      class={[
        INPUT_CLS,
        props.mono ? "font-mono" : "",
        props.invalid ? "border-status-error/70 focus:ring-status-error/60" : "",
      ].join(" ")}
    />
  );
}

function NotificationEventsEditor(props: {
  path: string;
  value: Record<string, boolean>;
  onChange: (next: Record<string, boolean>) => void;
}) {
  const [customKey, setCustomKey] = createSignal("");
  const [customError, setCustomError] = createSignal<string | null>(null);

  const liveEvents = KNOWN_NOTIFICATION_EVENTS.filter((e) => e.group === "live");
  const automationEvents = KNOWN_NOTIFICATION_EVENTS.filter((e) => e.group === "automation");
  const customKeys = createMemo(() =>
    Object.keys(props.value ?? {})
      .filter((k) => !KNOWN_EVENT_KEYS.has(k))
      .sort(),
  );

  function toggle(key: string, checked: boolean) {
    props.onChange({ ...(props.value ?? {}), [key]: checked });
  }

  function removeCustom(key: string) {
    const next = { ...(props.value ?? {}) };
    delete next[key];
    props.onChange(next);
  }

  function addCustom() {
    const key = customKey().trim();
    if (!key) return;
    if (!/^[A-Za-z0-9._:-]+$/.test(key)) {
      setCustomError("Event names can use letters, digits, `.`, `_`, `:` and `-`.");
      return;
    }
    setCustomError(null);
    setCustomKey("");
    if (Object.prototype.hasOwnProperty.call(props.value ?? {}, key)) return;
    props.onChange({ ...(props.value ?? {}), [key]: true });
  }

  const eventRow = (ev: NotificationEventDef) => (
    <label class="flex min-h-9 cursor-pointer items-start gap-2 rounded-lg border border-border/60 bg-background/50 px-2.5 py-2 transition-colors hover:bg-muted/40">
      <input
        type="checkbox"
        name={`${props.path}.${ev.key}`}
        checked={props.value?.[ev.key] ?? true}
        onChange={(e) => toggle(ev.key, e.currentTarget.checked)}
        class="mt-0.5 h-4 w-4 shrink-0 accent-action"
      />
      <span class="min-w-0">
        <span class="block text-xs font-medium text-foreground">{ev.label}</span>
        <span class="block truncate font-mono text-[10px] text-muted-foreground">{ev.key}</span>
      </span>
    </label>
  );

  return (
    <div class="space-y-4">
      <div class="space-y-2">
        <div class="text-[11px] font-medium text-muted-foreground">Live session &amp; room events</div>
        <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">{<For each={liveEvents}>{eventRow}</For>}</div>
      </div>

      <div class="space-y-2">
        <div class="text-[11px] font-medium text-muted-foreground">PR &amp; routine events</div>
        <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">{<For each={automationEvents}>{eventRow}</For>}</div>
      </div>

      <Show when={customKeys().length > 0}>
        <div class="space-y-2">
          <div class="text-[11px] font-medium text-muted-foreground">Custom events</div>
          <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <For each={customKeys()}>
              {(key) => (
                <div
                  data-custom-event={key}
                  class="flex min-h-9 items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/50 px-2.5 py-1.5"
                >
                  <label class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 font-mono text-xs text-foreground">
                    <input
                      type="checkbox"
                      name={`${props.path}.${key}`}
                      checked={Boolean(props.value?.[key])}
                      onChange={(e) => toggle(key, e.currentTarget.checked)}
                      class="h-4 w-4 shrink-0 accent-action"
                    />
                    <span class="truncate">{key}</span>
                  </label>
                  <button
                    type="button"
                    aria-label={`Remove ${key}`}
                    onClick={() => removeCustom(key)}
                    class="cursor-pointer rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <PhosphorIcon name="x" class="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </For>
          </div>
        </div>
      </Show>

      <div class="space-y-1.5 border-t border-border/60 pt-3">
        <label class="block text-[11px] font-medium text-muted-foreground">Add custom event key (e.g. from scripted routines)</label>
        <div class="flex gap-2">
          <input
            type="text"
            name="custom-notification-event"
            value={customKey()}
            onInput={(e) => {
              setCustomKey(e.currentTarget.value);
              if (customError()) setCustomError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addCustom();
              }
            }}
            placeholder="e.g. deploy.failed"
            autocapitalize="off"
            autocorrect="off"
            spellcheck={false}
            class={`${INPUT_CLS} flex-1 font-mono`}
          />
          <UiButton variant="outline" size="md" disabled={!customKey().trim()} onClick={addCustom}>
            Add event
          </UiButton>
        </div>
        <Show when={customError()}>{(err) => <p role="alert" class="text-[11px] text-status-error">{err()}</p>}</Show>
      </div>
    </div>
  );
}

/** One `LeashConfig` field, edited in the form its kind calls for, with blur/change autosave. */
export function ConfigFieldInput(props: {
  field: ConfigField;
  value: unknown;
  error?: string | null;
  resetTick?: number;
  onChange: (value: unknown) => void;
  /** Called when a discrete control changes or a text/number field blurs with a valid changed value. */
  onCommit?: () => void;
  /** Sets or clears a client-side validation error for this field (prevents saving while set). */
  onFieldError?: (error: string | null) => void;
  /** Reads and writes another path, for fields that edit a pair (`modelEffort`). */
  valueOf?: (path: string) => unknown;
  onChangePath?: (path: string, value: unknown) => void;
  /** Target daemon host (defaults to local). */
  hostId?: string;
}) {
  const daemon = useDaemon();
  const f = () => props.field;
  const id = () => `cfg-${f().path.replace(/\./g, "-")}`;
  const invalid = () => Boolean(props.error);
  const disabledAgents = createMemo(() => disabledAgentsFromStatus(daemon.stateFor(props.hostId).status?.available_agents));
  let textareaChanged = false;
  let textareaAtFocus = "";

  const Label = () => (
    <label for={id()} class="mb-1 block text-[11px] font-medium text-muted-foreground pointer-coarse:text-xs">
      {f().label}
    </label>
  );

  function commitDiscrete(value: unknown) {
    const prev = props.value;
    props.onChange(value);
    if (prev !== value && f().resetPaths && props.onChangePath) {
      for (const path of f().resetPaths!) {
        props.onChangePath(path, "default");
      }
    }
    const err = validateConfigField(f(), value);
    props.onFieldError?.(err);
    if (!err) props.onCommit?.();
  }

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
              onChange={(e) => commitDiscrete(e.currentTarget.checked)}
              class="h-4 w-4 shrink-0 accent-action pointer-coarse:h-5 pointer-coarse:w-5"
            />
            {f().label}
          </label>
        </Match>

        <Match when={f().kind === "agentSelect"}>
          <span class="mb-1.5 block text-[11px] font-medium text-muted-foreground pointer-coarse:text-xs">{f().label}</span>
          <div role="radiogroup" aria-label={f().label} class="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <For each={f().options ?? []}>
              {(o) => {
                const active = () => props.value === o.value;
                const disabled = () => disabledAgents().has(o.value as AgentKind);
                return (
                  <button
                    type="button"
                    role="radio"
                    data-agent-option={o.value}
                    data-agent-disabled={disabled() ? "true" : undefined}
                    aria-checked={active() ? "true" : "false"}
                    aria-disabled={disabled() ? "true" : undefined}
                    disabled={disabled()}
                    title={disabled() ? `${o.label} is not installed or ready on this host` : o.label}
                    onClick={() => {
                      if (!disabled()) commitDiscrete(o.value);
                    }}
                    class={[
                      "flex min-h-10 touch-manipulation items-center gap-2 rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors",
                      disabled()
                        ? active()
                          ? "cursor-not-allowed border-status-waiting/40 bg-status-waiting/8 text-muted-foreground opacity-60"
                          : "cursor-not-allowed border-border/60 bg-background/40 text-muted-foreground/70 opacity-45"
                        : active()
                          ? "cursor-pointer border-primary bg-accent text-foreground"
                          : "cursor-pointer border-border bg-background/70 text-muted-foreground hover:bg-muted hover:text-foreground",
                    ].join(" ")}
                  >
                    <AgentIcon agent={o.value} class={["h-4 w-4", disabled() ? "grayscale opacity-60" : ""].join(" ")} />
                    <span class="min-w-0 flex-1">
                      <span class="block truncate">{o.label}</span>
                      <Show when={disabled()}>
                        <span class="block text-[10px] font-normal text-muted-foreground">Unavailable</span>
                      </Show>
                    </span>
                  </button>
                );
              }}
            </For>
          </div>
        </Match>

        <Match when={f().kind === "select"}>
          <Label />
          <select
            id={id()}
            name={f().path}
            value={String(props.value ?? "")}
            onChange={(e) => commitDiscrete(e.currentTarget.value)}
            class={[INPUT_CLS, invalid() ? "border-status-error/70 focus:ring-status-error/60" : ""].join(" ")}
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
            aria-invalid={invalid() ? "true" : undefined}
            onFocus={(e) => {
              textareaChanged = false;
              textareaAtFocus = e.currentTarget.value;
            }}
            onInput={(e) => {
              textareaChanged = true;
              const next = e.currentTarget.value;
              props.onChange(next);
              if (invalid()) {
                props.onFieldError?.(validateConfigField(f(), next));
              }
            }}
            onBlur={(e) => {
              const next = e.currentTarget.value;
              const didChange = textareaChanged || next !== textareaAtFocus;
              textareaChanged = false;
              const err = validateConfigField(f(), next);
              props.onFieldError?.(err);
              if (!err) {
                textareaAtFocus = next;
                if (didChange) props.onCommit?.();
              }
            }}
            class={[
              `${TEXTAREA_CLS} font-mono`,
              invalid() ? "border-status-error/70 focus:ring-status-error/60" : "",
            ].join(" ")}
          />
        </Match>

        <Match when={f().kind === "events"}>
          <span class="mb-1.5 block text-[11px] font-medium text-muted-foreground">{f().label}</span>
          <NotificationEventsEditor
            path={f().path}
            value={(props.value as Record<string, boolean>) ?? {}}
            onChange={(next) => commitDiscrete(next)}
          />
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
            resetTick={props.resetTick}
            onDraftInput={(text) => {
              const trimmed = text.trim();
              if (trimmed === "") {
                if (invalid()) props.onFieldError?.(`${f().path} must be a valid number`);
                return;
              }
              const n = Number(trimmed);
              if (!Number.isFinite(n)) {
                if (invalid()) props.onFieldError?.(`${f().path} must be a valid number`);
                return;
              }
              props.onChange(n);
              if (invalid()) props.onFieldError?.(validateConfigField(f(), n));
            }}
            onDraftBlur={(text, changed) => {
              const trimmed = text.trim();
              const n = trimmed === "" ? Number.NaN : Number(trimmed);
              const err = validateConfigField(f(), n);
              props.onFieldError?.(err);
              if (err) return false;
              props.onChange(n);
              if (changed) props.onCommit?.();
              return true;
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
            resetTick={props.resetTick}
            onDraftInput={(text) => {
              const list = splitListInput(text);
              props.onChange(f().kind === "optionalList" && list.length === 0 ? null : list);
              if (invalid()) props.onFieldError?.(null);
            }}
            onDraftBlur={(text, changed) => {
              const list = splitListInput(text);
              const val = f().kind === "optionalList" && list.length === 0 ? null : list;
              props.onChange(val);
              props.onFieldError?.(null);
              if (changed) props.onCommit?.();
              return true;
            }}
          />
        </Match>

        <Match when={f().kind === "modelEffort"}>
          <div class="mb-1 text-[11px] font-medium text-muted-foreground pointer-coarse:text-xs">{f().label}</div>
          <ModelEffortPicker
            id={id()}
            hostId={props.hostId}
            agent={String(f().agentPath ? (props.valueOf?.(f().agentPath!) ?? "claude") : (f().agent ?? "claude"))}
            defaultValue="default"
            model={String(props.value ?? "")}
            effort={String(props.valueOf?.(f().effortPath ?? "") ?? "")}
            onModel={(v) => {
              props.onChange(v);
              props.onFieldError?.(null);
              props.onCommit?.();
            }}
            onEffort={(v) => {
              if (f().effortPath) {
                props.onChangePath?.(f().effortPath!, v);
                props.onFieldError?.(null);
                props.onCommit?.();
              }
            }}
            mode={f().modePath ? String(props.valueOf?.(f().modePath!) ?? "") : undefined}
            onMode={
              f().modePath
                ? (v) => {
                    props.onChangePath?.(f().modePath!, v);
                    props.onFieldError?.(null);
                    props.onCommit?.();
                  }
                : undefined
            }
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
            resetTick={props.resetTick}
            onDraftInput={(text) => {
              props.onChange(text);
              if (invalid()) props.onFieldError?.(validateConfigField(f(), text));
            }}
            onDraftBlur={(text, changed) => {
              const err = validateConfigField(f(), text);
              props.onFieldError?.(err);
              if (err) return false;
              if (changed) props.onCommit?.();
              return true;
            }}
          />
        </Match>
      </Switch>
      <Show when={f().hint}>{(hint) => <p class="mt-1 text-[11px] text-muted-foreground">{hint()}</p>}</Show>
      <Show when={props.error}>
        {(err) => (
          <p data-field-error={f().path} role="alert" class="mt-1 text-[11px] text-status-error">
            {err()}
          </p>
        )}
      </Show>
    </div>
  );
}
