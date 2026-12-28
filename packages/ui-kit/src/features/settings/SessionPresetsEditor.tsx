import { For, Show, createMemo, createSignal } from "solid-js";
import { AgentIcon } from "../../components/AgentIcon";
import { ModelEffortPicker } from "../../components/ModelEffortPicker";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { AgentKind, SessionPreset } from "../../daemon/generated/protocol";
import { AGENT_ORDER, agentDisplayName, disabledAgentsFromStatus } from "../../lib/format";
import {
  AGENT_OPTIONS,
  MAX_SESSION_PRESETS,
  MAX_SESSION_PRESET_NAME,
  validateSessionPresets,
} from "./fields";

interface PresetDraft {
  id: string;
  name: string;
  agent: AgentKind;
  model: string;
  effort: string;
  mode: string;
}

function makePresetId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().slice(0, 8);
  }
  return `preset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function emptyDraft(defaultAgent: AgentKind): PresetDraft {
  return {
    id: makePresetId(),
    name: "",
    agent: defaultAgent,
    model: "",
    effort: "",
    mode: "",
  };
}

/**
 * Full CRUD manager for `config.sessionPresets`. Any add, edit or delete commits immediately
 * through `onChange` so Settings stays autosaved.
 */
export function SessionPresetsEditor(props: {
  presets: SessionPreset[];
  defaultAgent: AgentKind;
  hostId?: string;
  disabled?: boolean;
  error?: string | null;
  onChange: (next: SessionPreset[]) => void;
}) {
  const daemon = useDaemon();
  const disabledAgents = createMemo(() => disabledAgentsFromStatus(daemon.stateFor(props.hostId).status?.available_agents));
  const [editingId, setEditingId] = createSignal<string | null>(null);
  const [creating, setCreating] = createSignal(false);
  const [draft, setDraft] = createSignal<PresetDraft | null>(null);
  const [formError, setFormError] = createSignal<string | null>(null);

  const patch = (fields: Partial<PresetDraft>) =>
    setDraft((d) => (d ? { ...d, ...fields } : d));

  function startNew() {
    if (props.presets.length >= MAX_SESSION_PRESETS) {
      setFormError(`At most ${MAX_SESSION_PRESETS} presets are allowed.`);
      return;
    }
    setFormError(null);
    setEditingId(null);
    setCreating(true);
    const unavailable = disabledAgents();
    const preferred = !unavailable.has(props.defaultAgent)
      ? props.defaultAgent
      : (AGENT_ORDER.find((a) => !unavailable.has(a)) ?? props.defaultAgent);
    setDraft(emptyDraft(preferred));
  }

  function startEdit(preset: SessionPreset) {
    setFormError(null);
    setCreating(false);
    setEditingId(preset.id);
    setDraft({
      id: preset.id,
      name: preset.name,
      agent: preset.agent,
      model: preset.model ?? "",
      effort: preset.effort ?? "",
      mode: preset.mode ?? "",
    });
  }

  function cancel() {
    setCreating(false);
    setEditingId(null);
    setDraft(null);
    setFormError(null);
  }

  function submit(e: Event) {
    e.preventDefault();
    const d = draft();
    if (!d) return;
    const cleaned: SessionPreset = {
      id: d.id.trim() || makePresetId(),
      name: d.name.trim(),
      agent: d.agent,
      model: d.model.trim(),
      effort: d.effort.trim(),
      mode: d.mode.trim(),
    };
    const next = creating()
      ? [...props.presets, cleaned]
      : props.presets.map((p) => (p.id === editingId() ? cleaned : p));
    const err = validateSessionPresets(next);
    if (err) {
      setFormError(err);
      return;
    }
    setFormError(null);
    props.onChange(next);
    cancel();
  }

  function remove(id: string) {
    const next = props.presets.filter((p) => p.id !== id);
    props.onChange(next);
    if (editingId() === id) cancel();
  }

  const formOpen = () => creating() || editingId() !== null;

  return (
    <section
      data-settings-section="session-presets"
      class="space-y-4 py-6 first:pt-0 last:pb-0"
    >
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 class="text-sm font-semibold tracking-tight text-foreground">
            Session presets ({props.presets.length}/{MAX_SESSION_PRESETS})
          </h3>
          <p class="mt-0.5 text-xs text-muted-foreground">
            One-click New Session combinations of agent, model, effort and permission mode.
          </p>
        </div>
        <Show when={!formOpen()}>
          <UiButton
            variant="outline"
            size="sm"
            disabled={props.disabled || props.presets.length >= MAX_SESSION_PRESETS}
            onClick={startNew}
          >
            <PhosphorIcon name="plus" class="h-3.5 w-3.5" />
            Add preset
          </UiButton>
        </Show>
      </div>

      <Show when={props.error}>
        {(err) => (
          <div data-field-error="sessionPresets" role="alert" class="rounded-md border border-status-error/35 bg-status-error/10 px-3 py-2 text-xs text-status-error">
            {err()}
          </div>
        )}
      </Show>

      <Show when={draft()}>
        {(d) => (
          <form
            data-preset-form={creating() ? "new" : d().id}
            onSubmit={submit}
            class="space-y-3 rounded-lg border border-primary/40 bg-background/70 p-3.5"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-semibold text-foreground">
                {creating() ? "New preset" : `Edit "${props.presets.find((p) => p.id === editingId())?.name ?? ""}"`}
              </span>
            </div>

            <Show when={formError()}>
              {(err) => (
                <div data-preset-form-error="" role="alert" class="rounded-md border border-status-error/35 bg-status-error/10 px-2.5 py-1.5 text-xs text-status-error">
                  {err()}
                </div>
              )}
            </Show>

            <div>
              <label for="preset-name" class="mb-1 block text-[11px] font-medium text-muted-foreground">
                Preset name
              </label>
              <input
                id="preset-name"
                type="text"
                name="preset-name"
                maxlength={MAX_SESSION_PRESET_NAME}
                value={d().name}
                onInput={(e) => {
                  patch({ name: e.currentTarget.value });
                  if (formError()) setFormError(null);
                }}
                placeholder="e.g. Claude · Plan mode"
                class={INPUT_CLS}
              />
            </div>

            <div>
              <span class="mb-1.5 block text-[11px] font-medium text-muted-foreground">Agent</span>
              <div role="radiogroup" aria-label="Preset agent" class="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <For each={AGENT_OPTIONS}>
                  {(opt) => {
                    const active = () => d().agent === opt.value;
                    const disabled = () => disabledAgents().has(opt.value);
                    return (
                      <button
                        type="button"
                        role="radio"
                        data-preset-agent={opt.value}
                        data-agent-disabled={disabled() ? "true" : undefined}
                        aria-checked={active() ? "true" : "false"}
                        aria-disabled={disabled() ? "true" : undefined}
                        disabled={disabled()}
                        title={disabled() ? `${opt.label} is not installed or ready on this host` : opt.label}
                        onClick={() => {
                          if (!disabled()) patch({ agent: opt.value, model: "", effort: "", mode: "" });
                        }}
                        class={[
                          "flex min-h-9 touch-manipulation items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs font-medium transition-colors",
                          disabled()
                            ? active()
                              ? "cursor-not-allowed border-status-waiting/40 bg-status-waiting/8 text-muted-foreground opacity-60"
                              : "cursor-not-allowed border-border/60 bg-background/40 text-muted-foreground/70 opacity-45"
                            : active()
                              ? "cursor-pointer border-primary bg-accent text-foreground"
                              : "cursor-pointer border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground",
                        ].join(" ")}
                      >
                        <AgentIcon agent={opt.value} class={["h-4 w-4", disabled() ? "grayscale opacity-60" : ""].join(" ")} />
                        <span class="min-w-0 flex-1">
                          <span class="block truncate">{opt.label}</span>
                          <Show when={disabled()}>
                            <span class="block text-[10px] font-normal text-muted-foreground">Unavailable</span>
                          </Show>
                        </span>
                      </button>
                    );
                  }}
                </For>
              </div>
            </div>

            <ModelEffortPicker
              id="preset-picker"
              hostId={props.hostId}
              agent={d().agent}
              defaultValue=""
              model={d().model}
              effort={d().effort}
              mode={d().mode}
              onModel={(v) => patch({ model: v })}
              onEffort={(v) => patch({ effort: v })}
              onMode={(v) => patch({ mode: v })}
            />

            <div class="flex items-center justify-end gap-2 pt-1">
              <UiButton variant="ghost" size="sm" onClick={cancel}>
                Cancel
              </UiButton>
              <UiButton type="submit" size="sm" disabled={props.disabled}>
                {creating() ? "Save preset" : "Update preset"}
              </UiButton>
            </div>
          </form>
        )}
      </Show>

      <Show
        when={props.presets.length > 0}
        fallback={
          <Show when={!formOpen()}>
            <div class="rounded-lg border border-dashed border-border/80 px-3 py-5 text-center text-xs text-muted-foreground">
              No saved presets yet. Add one here or from the New Session dialog.
            </div>
          </Show>
        }
      >
        <div class="space-y-2">
          <For each={props.presets} keyed={(p) => p.id}>
            {(preset) => {
              const unavailable = () => disabledAgents().has(preset().agent);
              return (
                <div
                  data-preset-item={preset().id}
                  data-agent-disabled={unavailable() ? "true" : undefined}
                  class={[
                    "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2.5",
                    unavailable() ? "border-border/60 bg-background/30 opacity-65" : "border-border/80 bg-background/60",
                  ].join(" ")}
                >
                  <div class="flex min-w-0 flex-1 items-center gap-2.5">
                    <AgentIcon agent={preset().agent} class={["h-4 w-4", unavailable() ? "grayscale opacity-60" : ""].join(" ")} />
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center gap-1.5">
                        <span class="truncate text-xs font-semibold text-foreground">{preset().name}</span>
                        <Show when={unavailable()}>
                          <Badge variant="secondary">unavailable</Badge>
                        </Show>
                      </div>
                      <div class="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                        <span>{agentDisplayName(preset().agent)}</span>
                        <Show when={preset().model}>
                          {(m) => <Badge variant="secondary">{m()}</Badge>}
                        </Show>
                        <Show when={preset().effort}>
                          {(ef) => <Badge variant="secondary">effort: {ef()}</Badge>}
                        </Show>
                        <Show when={preset().mode}>
                          {(mo) => <Badge variant="secondary">mode: {mo()}</Badge>}
                        </Show>
                        <Show when={!preset().model && !preset().effort && !preset().mode}>
                          <span class="opacity-70">agent defaults</span>
                        </Show>
                      </div>
                    </div>
                  </div>
                  <div class="flex shrink-0 items-center gap-1">
                    <UiButton
                      variant="ghost"
                      size="sm"
                      disabled={props.disabled}
                      onClick={() => startEdit(preset())}
                    >
                      Edit
                    </UiButton>
                    <UiButton
                      variant="ghost"
                      size="sm"
                      disabled={props.disabled}
                      class="text-status-error hover:text-status-error/80"
                      onClick={() => remove(preset().id)}
                    >
                      Delete
                    </UiButton>
                  </div>
                </div>
              );
            }}
          </For>
        </div>
      </Show>
    </section>
  );
}
