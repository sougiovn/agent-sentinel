import { For, Show, createMemo, createSignal, onCleanup } from "solid-js";
import { useToasts } from "../../app/toasts";
import { Badge, INPUT_CLS, TEXTAREA_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { ElicitationAction, JsonValue, PendingElicitation } from "../../daemon/generated/protocol";
import {
  elicitationDescription,
  elicitationFields,
  elicitationLabel,
  elicitationOptions,
  elicitationRequired,
  elicitationSecret,
  elicitationSteps,
  formatCountdown,
  type ElicitationStep,
  type FieldSchema,
} from "../../lib/elicitations";
import { agentShortName, folderName, formatRelativeTime } from "../../lib/format";

type FormValue = string | number | boolean | string[];

function initialValue(field: FieldSchema): FormValue {
  const fallback = field.default;
  switch (field.type) {
    case "array":
      return Array.isArray(fallback) ? fallback.filter((v): v is string => typeof v === "string") : [];
    case "boolean":
      return typeof fallback === "boolean" ? fallback : false;
    case "number":
    case "integer":
      return typeof fallback === "number" ? fallback : "";
    default:
      return typeof fallback === "string" ? fallback : "";
  }
}

/** One form elicitation: the agent's questions, one step at a time, then submit or dismiss. */
export function ElicitationCard(props: {
  elicitation: PendingElicitation;
  hostId?: string;
  /** The inbox shows which session asks and links to it; the chat already knows. */
  onOpenSession?: (sessionId: string) => void;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [busy, setBusy] = createSignal(false);
  const [invalid, setInvalid] = createSignal<string | null>(null);
  const [stepIndex, setStepIndex] = createSignal(0);

  const schema = createMemo(() => props.elicitation.requested_schema);
  const formFields = createMemo(() => elicitationFields(schema()));
  const formSteps = createMemo(() => elicitationSteps(schema()));
  const required = createMemo(() => elicitationRequired(schema()));
  const [values, setValues] = createSignal<Record<string, FormValue>>(
    Object.fromEntries(formFields().map((field) => [field.key, initialValue(field.schema)])),
  );
  const [other, setOther] = createSignal<Record<string, boolean>>({});
  let focusOtherNext = false;
  const session = createMemo(
    () => daemon.stateFor(props.hostId).sessions.find((s) => s.id === props.elicitation.session_id) ?? null,
  );

  const [now, setNow] = createSignal(Date.now());
  if (props.elicitation.expires_at_ms != null) {
    const ticker = setInterval(() => setNow(Date.now()), 1000);
    onCleanup(() => clearInterval(ticker));
  }
  const remainingMs = createMemo(() =>
    props.elicitation.expires_at_ms == null ? null : props.elicitation.expires_at_ms - now(),
  );

  const current = createMemo(() => formSteps()[stepIndex()]);
  const isFirst = createMemo(() => stepIndex() === 0);
  const isLast = createMemo(() => stepIndex() >= formSteps().length - 1);
  const message = createMemo(() => props.elicitation.message.trim());
  // OpenCode's message is usually the generic word "Questions"; the field titles carry the real text.
  const showMessage = createMemo(() => formSteps().length === 0 || !/^questions?$/i.test(message()));

  function setValue(key: string, value: FormValue): void {
    setValues((current) => ({ ...current, [key]: value }));
    setInvalid(null);
  }

  function selectOption(step: ElicitationStep, value: string): void {
    setValue(step.key, value);
    if (step.customKey) setValue(step.customKey, "");
    setOther((current) => ({ ...current, [step.key]: false }));
  }

  function selectOther(step: ElicitationStep): void {
    focusOtherNext = true;
    setValue(step.key, step.schema.type === "array" ? [] : "");
    setOther((current) => ({ ...current, [step.key]: true }));
  }

  function isOther(step: ElicitationStep): boolean {
    const typed = step.customKey ? String(values()[step.customKey] ?? "").trim().length > 0 : false;
    return typed || other()[step.key] === true;
  }

  function content(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const field of formFields()) {
      const value = values()[field.key];
      if (field.schema.type === "array") {
        if (Array.isArray(value) && value.length > 0) out[field.key] = value;
      } else if (typeof value === "boolean") {
        out[field.key] = value;
      } else if (typeof value === "number") {
        if (Number.isFinite(value)) out[field.key] = value;
      } else if (typeof value === "string" && value.trim().length > 0) {
        out[field.key] = value;
      }
    }
    for (const step of formSteps()) {
      if (step.otherValue && isOther(step)) out[step.key] = step.otherValue;
    }
    return out;
  }

  function firstMissingRequired(): { index: number; label: string } | null {
    for (let i = 0; i < formSteps().length; i += 1) {
      const step = formSteps()[i]!;
      if (!required().has(step.key)) continue;
      const value = values()[step.key];
      const typed = step.customKey ? String(values()[step.customKey] ?? "").trim() : "";
      if (step.schema.type === "array") {
        const minimum = Math.max(step.schema.minItems ?? 0, 1);
        const selected = Array.isArray(value) ? value.length : 0;
        if (selected + (typed ? 1 : 0) < minimum) return { index: i, label: elicitationLabel(step) };
        continue;
      }
      if (step.schema.type === "boolean") continue;
      if (step.schema.type === "number" || step.schema.type === "integer") {
        if (typeof value !== "number" || !Number.isFinite(value)) {
          return { index: i, label: elicitationLabel(step) };
        }
        continue;
      }
      if (String(value ?? "").trim().length === 0 && typed.length === 0) {
        return { index: i, label: elicitationLabel(step) };
      }
    }
    return null;
  }

  function go(delta: number): void {
    setStepIndex((i) => Math.max(0, Math.min(formSteps().length - 1, i + delta)));
    setInvalid(null);
  }

  async function submit(): Promise<void> {
    const missing = firstMissingRequired();
    if (missing) {
      setStepIndex(missing.index);
      setInvalid(`Answer “${missing.label}” before submitting.`);
      return;
    }
    await decide("accept");
  }

  async function decide(action: ElicitationAction): Promise<void> {
    setBusy(true);
    setInvalid(null);
    try {
      await daemon.apiFor(props.hostId).resolveElicitation(props.elicitation.session_id, props.elicitation.request_id, {
        action,
        content: action === "accept" ? (content() as JsonValue) : null,
      });
    } catch (err) {
      toasts.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      data-elicitation={props.elicitation.request_id}
      class="space-y-3 rounded-xl border border-accent-gold/50 bg-accent-gold-soft/45 p-3 shadow-sm"
    >
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-1.5">
            <Badge variant="info">
              Question
            </Badge>
            <Show when={formSteps().length > 1}>
              <span class="text-[11px] font-medium text-muted-foreground">
                {stepIndex() + 1} of {formSteps().length}
              </span>
            </Show>
            <Show when={props.onOpenSession ? session() : null}>
              {(s) => (
                <>
                  <Badge variant="default" class="font-mono">
                    {agentShortName(s().agent)}
                  </Badge>
                  <span class="truncate text-xs text-muted-foreground">{s().title || folderName(s().cwd)}</span>
                </>
              )}
            </Show>
          </div>
          <Show when={showMessage()}>
            <div class="mt-1 break-words text-xs text-muted-foreground">{message()}</div>
          </Show>
        </div>
        <Show
          when={remainingMs() != null}
          fallback={
            <span class="shrink-0 text-[11px] text-muted-foreground">
              {formatRelativeTime(props.elicitation.created_at_ms)}
            </span>
          }
        >
          <span
            data-elicitation-countdown
            class={[
              "shrink-0 font-mono text-[11px] tabular-nums",
              remainingMs()! <= 30_000 ? "text-status-waiting" : "text-muted-foreground",
            ].join(" ")}
            title="The agent stops waiting for an answer when this runs out"
          >
            {remainingMs()! > 0 ? `Expires in ${formatCountdown(remainingMs()!)}` : "Expiring…"}
          </span>
        </Show>
      </div>

      <Show when={current()}>
        {(step) => {
          const options = createMemo(() => elicitationOptions(step()));
          const value = () => values()[step().key];
          const selected = (option: string) =>
            step().schema.type === "array"
              ? Array.isArray(value()) && (value() as string[]).includes(option)
              : value() === option && !isOther(step());
          return (
            <div class="space-y-2">
              <div>
                <div class="text-sm font-semibold text-foreground">
                  {elicitationLabel(step())}
                  <Show when={required().has(step().key)}>
                    <span class="text-status-error"> *</span>
                  </Show>
                </div>
                <Show when={elicitationDescription(step())}>
                  {(description) => <div class="text-xs text-muted-foreground">{description()}</div>}
                </Show>
              </div>

              <Show when={options().length > 0}>
                <div class="space-y-1.5">
                  <For each={options()}>
                    {(option) => (
                      <label
                        class={[
                          "flex cursor-pointer items-start gap-2.5 rounded-lg border px-2.5 py-2 text-sm transition-colors",
                          selected(option.value)
                            ? "border-action/60 bg-action/10 text-foreground"
                            : "border-border/70 bg-background/60 text-foreground/90 hover:bg-accent/50",
                        ].join(" ")}
                      >
                        <input
                          type={step().schema.type === "array" ? "checkbox" : "radio"}
                          name={`elicit-${props.elicitation.request_id}-${step().key}`}
                          class="mt-0.5 h-4 w-4 shrink-0 accent-action"
                          checked={selected(option.value)}
                          onChange={(e) => {
                            if (step().schema.type === "array") {
                              const current = Array.isArray(value()) ? (value() as string[]) : [];
                              setValue(
                                step().key,
                                e.currentTarget.checked
                                  ? [...current, option.value]
                                  : current.filter((v) => v !== option.value),
                              );
                            } else {
                              selectOption(step(), option.value);
                            }
                          }}
                        />
                        <span class="min-w-0">
                          <span class="block font-medium leading-snug">{option.label}</span>
                          <Show when={option.description}>
                            <span class="mt-0.5 block text-xs text-muted-foreground">{option.description}</span>
                          </Show>
                        </span>
                      </label>
                    )}
                  </For>

                  <Show when={step().customKey}>
                    <Show when={step().schema.type !== "array"}>
                      <label
                        class={[
                          "flex cursor-pointer items-start gap-2.5 rounded-lg border px-2.5 py-2 text-sm transition-colors",
                          isOther(step())
                            ? "border-action/60 bg-action/10 text-foreground"
                            : "border-border/70 bg-background/60 text-foreground/90 hover:bg-accent/50",
                        ].join(" ")}
                      >
                        <input
                          type="radio"
                          name={`elicit-${props.elicitation.request_id}-${step().key}`}
                          class="mt-0.5 h-4 w-4 shrink-0 accent-action"
                          checked={isOther(step())}
                          onChange={() => selectOther(step())}
                        />
                        <span class="font-medium leading-snug">Other</span>
                      </label>
                      <Show when={isOther(step())}>
                        <textarea
                          ref={(el) => {
                            if (focusOtherNext) {
                              focusOtherNext = false;
                              queueMicrotask(() => el.focus());
                            }
                          }}
                          rows={2}
                          class={TEXTAREA_CLS}
                          placeholder="Type your own answer"
                          value={String(values()[step().customKey!] ?? "")}
                          onInput={(e) => {
                            setOther((current) => ({ ...current, [step().key]: true }));
                            setValue(step().customKey!, e.currentTarget.value);
                          }}
                        />
                      </Show>
                    </Show>
                    <Show when={step().schema.type === "array"}>
                      <textarea
                        rows={2}
                        class={TEXTAREA_CLS}
                        placeholder="Add your own answer (optional)"
                        value={String(values()[step().customKey!] ?? "")}
                        onInput={(e) => setValue(step().customKey!, e.currentTarget.value)}
                      />
                    </Show>
                  </Show>
                </div>
              </Show>

              <Show when={options().length === 0}>
                <Show when={step().schema.type === "boolean"}>
                  <label class="flex cursor-pointer items-center gap-2.5 rounded-lg border border-border/70 bg-background/60 px-2.5 py-2 text-sm text-foreground">
                    <input
                      type="checkbox"
                      class="h-4 w-4 accent-action"
                      checked={Boolean(value())}
                      onChange={(e) => setValue(step().key, e.currentTarget.checked)}
                    />
                    <span>Yes</span>
                  </label>
                </Show>

                <Show when={step().schema.type === "number" || step().schema.type === "integer"}>
                  <input
                    type="number"
                    class={INPUT_CLS}
                    step={step().schema.type === "integer" ? 1 : "any"}
                    min={step().schema.minimum}
                    max={step().schema.maximum}
                    value={typeof value() === "number" ? String(value()) : ""}
                    onInput={(e) => {
                      const raw = e.currentTarget.value;
                      setValue(step().key, raw === "" ? "" : Number(raw));
                    }}
                  />
                </Show>

                <Show
                  when={
                    step().schema.type !== "boolean" &&
                    step().schema.type !== "number" &&
                    step().schema.type !== "integer"
                  }
                >
                  <input
                    type={elicitationSecret(step()) ? "password" : "text"}
                    autocomplete="off"
                    class={INPUT_CLS}
                    value={String(value() ?? "")}
                    onInput={(e) => setValue(step().key, e.currentTarget.value)}
                  />
                </Show>
              </Show>
            </div>
          );
        }}
      </Show>

      <Show when={invalid()}>
        {(text) => <div class="text-xs text-status-waiting">{text()}</div>}
      </Show>

      <div class="flex items-center justify-between gap-2">
        <UiButton variant="ghost" size="sm" disabled={busy()} onClick={() => void decide("cancel")}>
          Dismiss
        </UiButton>
        <div class="flex items-center gap-2">
          <UiButton
            variant="secondary"
            size="sm"
            disabled={busy() || isFirst()}
            onClick={() => go(-1)}
          >
            Previous
          </UiButton>
          <Show
            when={!isLast()}
            fallback={
              <UiButton variant="success" size="sm" disabled={busy()} onClick={() => void submit()}>
                Submit
              </UiButton>
            }
          >
            <UiButton variant="secondary" size="sm" disabled={busy()} onClick={() => go(1)}>
              Next
            </UiButton>
          </Show>
        </div>
      </div>
    </div>
  );
}
