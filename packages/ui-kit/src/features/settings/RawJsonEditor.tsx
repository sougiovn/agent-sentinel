import hljs from "highlight.js/lib/core";
import jsonLang from "highlight.js/lib/languages/json";
import { Show, createEffect, createMemo, createSignal, untrack } from "solid-js";
import { LeashLoader } from "../../components/LeashLoader";
import { UiButton } from "../../components/primitives";
import type { LeashConfig } from "../../daemon/generated/protocol";
import { validateConfig } from "./fields";

hljs.registerLanguage("json", jsonLang);

function pretty(cfg: LeashConfig): string {
  return JSON.stringify(cfg, null, 2);
}

function highlightJson(code: string): string {
  // Trailing newline keeps the <pre> scroll height identical when the textarea ends with a blank line.
  const padded = code.endsWith("\n") ? `${code} ` : code;
  return hljs.highlight(padded, { language: "json", ignoreIllegals: true }).value;
}

/** Shared exact typography & padding so the caret and highlighted tokens stay pixel-aligned. */
const LAYER_CLS =
  "m-0 border-0 p-3.5 font-mono text-[16px] leading-6 tracking-normal whitespace-pre [tab-size:2] pointer-fine:text-xs";

/**
 * Full-height raw `config.json` editor with highlight.js JSON syntax highlighting. Mirrors the
 * live config, validates syntax and schema constraints locally, and autosaves on blur (or on
 * Apply) when valid. Invalid JSON prevents saving and stays visible with an inline error.
 */
export function RawJsonEditor(props: {
  cfg: LeashConfig;
  saving: boolean;
  resetTick: number;
  externalError?: string | null;
  onSaveConfig: (next: LeashConfig) => Promise<boolean>;
  onValidStateChange?: (invalid: boolean) => void;
}) {
  const initial = untrack(() => pretty(props.cfg));
  const [text, setText] = createSignal(initial);
  const [localError, setLocalError] = createSignal<string | null>(null);
  const [dirty, setDirty] = createSignal(false);
  let focused = false;
  let lastSavedJson = initial;
  let textareaEl: HTMLTextAreaElement | undefined;
  let preEl: HTMLPreElement | undefined;

  const highlighted = createMemo(() => highlightJson(text()));

  function syncScroll() {
    if (!textareaEl || !preEl) return;
    preEl.scrollTop = textareaEl.scrollTop;
    preEl.scrollLeft = textareaEl.scrollLeft;
  }

  createEffect(
    () => [props.cfg, props.resetTick] as const,
    ([cfg], prev) => {
      const reset = prev !== undefined && props.resetTick !== prev[1];
      const formatted = pretty(cfg);
      if (reset) {
        lastSavedJson = formatted;
        setText(formatted);
        setLocalError(null);
        setDirty(false);
        props.onValidStateChange?.(false);
        return;
      }
      if (!focused && !dirty() && !localError()) {
        lastSavedJson = formatted;
        setText(formatted);
      }
    },
  );

  function parseAndValidate(raw: string): { ok: true; cfg: LeashConfig } | { ok: false; error: string } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return { ok: false, error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Config must be a JSON object." };
    }
    const candidate = { ...props.cfg, ...(parsed as Partial<LeashConfig>) };
    const invalid = validateConfig(candidate);
    if (invalid) {
      return { ok: false, error: invalid.message };
    }
    return { ok: true, cfg: candidate };
  }

  function updateDraft(next: string) {
    setText(next);
    setDirty(next !== lastSavedJson);
    if (localError()) {
      const check = parseAndValidate(next);
      if (check.ok) {
        setLocalError(null);
        props.onValidStateChange?.(false);
      } else {
        setLocalError(check.error);
      }
    }
  }

  async function commit(raw: string) {
    const res = parseAndValidate(raw);
    if (!res.ok) {
      setLocalError(res.error);
      props.onValidStateChange?.(true);
      return;
    }
    setLocalError(null);
    props.onValidStateChange?.(false);
    const saved = await props.onSaveConfig(res.cfg);
    if (saved) {
      const formatted = pretty(res.cfg);
      lastSavedJson = formatted;
      setText(formatted);
      setDirty(false);
    }
  }

  function format() {
    const res = parseAndValidate(text());
    if (!res.ok) {
      setLocalError(res.error);
      props.onValidStateChange?.(true);
      return;
    }
    setLocalError(null);
    props.onValidStateChange?.(false);
    setText(JSON.stringify(JSON.parse(text()), null, 2));
  }

  function reset() {
    const formatted = pretty(props.cfg);
    lastSavedJson = formatted;
    setText(formatted);
    setLocalError(null);
    setDirty(false);
    props.onValidStateChange?.(false);
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (e.key === "Tab" && textareaEl) {
      e.preventDefault();
      const start = textareaEl.selectionStart;
      const end = textareaEl.selectionEnd;
      const cur = text();
      const next = `${cur.slice(0, start)}  ${cur.slice(end)}`;
      updateDraft(next);
      queueMicrotask(() => {
        if (!textareaEl) return;
        textareaEl.selectionStart = start + 2;
        textareaEl.selectionEnd = start + 2;
        syncScroll();
      });
    }
  }

  const shownError = () => localError() ?? props.externalError ?? null;

  return (
    <section
      data-settings-section="raw-json"
      class="flex min-h-0 flex-1 flex-col gap-3"
    >
      <div class="flex shrink-0 flex-wrap items-start justify-between gap-2">
        <div>
          <h3 class="text-sm font-semibold tracking-tight text-foreground">config.json</h3>
          <p class="mt-0.5 text-xs text-muted-foreground">
            Edit the full daemon configuration directly. Valid changes autosave when you leave the editor.
          </p>
        </div>
        <div class="flex items-center gap-1.5">
          <UiButton variant="ghost" size="sm" disabled={props.saving} onClick={format}>
            Format
          </UiButton>
          <Show when={dirty() || localError()}>
            <UiButton variant="ghost" size="sm" disabled={props.saving} onClick={reset}>
              Revert
            </UiButton>
          </Show>
          <UiButton
            variant="outline"
            size="sm"
            disabled={props.saving || !dirty()}
            onClick={() => void commit(text())}
          >
            {props.saving ? (
              <>
                <LeashLoader class="h-4 w-4" />
                Saving…
              </>
            ) : (
              "Apply"
            )}
          </UiButton>
        </div>
      </div>

      <Show when={shownError()}>
        {(err) => (
          <div
            data-json-error=""
            role="alert"
            class="shrink-0 rounded-md border border-status-error/35 bg-status-error/10 px-3 py-2 font-mono text-xs text-status-error"
          >
            {err()}
          </div>
        )}
      </Show>

      <div
        data-json-editor-frame=""
        class={[
          "relative min-h-0 flex-1 overflow-hidden rounded-lg border bg-code-surface transition-colors focus-within:ring-2",
          shownError()
            ? "border-status-error/70 focus-within:ring-status-error/50"
            : "border-input focus-within:ring-ring/60",
        ].join(" ")}
      >
        <pre
          ref={preEl}
          aria-hidden="true"
          data-json-highlight=""
          class={`leash-hljs pointer-events-none absolute inset-0 overflow-hidden select-none ${LAYER_CLS}`}
        >
          <code class="language-json block font-mono" innerHTML={highlighted()} />
        </pre>
        <textarea
          ref={textareaEl}
          data-raw-json-editor=""
          aria-label="Raw config JSON"
          aria-invalid={shownError() ? "true" : undefined}
          value={text()}
          wrap="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck={false}
          onFocus={() => {
            focused = true;
          }}
          onScroll={syncScroll}
          onKeyDown={handleKeyDown}
          onInput={(e) => {
            updateDraft(e.currentTarget.value);
            syncScroll();
          }}
          onBlur={() => {
            focused = false;
            if (!dirty()) return;
            void commit(text());
          }}
          class={`scroll-touch relative z-10 block h-full w-full resize-none overflow-auto bg-transparent text-transparent caret-foreground selection:bg-accent-gold/30 focus:outline-none ${LAYER_CLS}`}
        />
      </div>
    </section>
  );
}
