import { Show, createEffect, createMemo, createSignal } from "solid-js";
import { useToasts } from "../../app/toasts";
import { LeashLoader } from "../../components/LeashLoader";
import { TEXTAREA_CLS } from "../../components/primitives";
import type { ProjectSummary } from "../../daemon/generated/protocol";
import { errorMessage } from "../../lib/format";
import type { ProjectHeaderController } from "./projectHeader";

export const MAX_DESCRIPTION_PREVIEW_CHARS = 250;

export function ProjectDescription(props: {
  project: ProjectSummary;
  controller: ProjectHeaderController;
}) {
  const toasts = useToasts();
  const [expanded, setExpanded] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [textareaEl, setTextareaEl] = createSignal<HTMLTextAreaElement | null>(null);
  let editorEl: HTMLDivElement | null = null;

  const saved = () => props.project.description ?? "";
  const chars = createMemo(() => Array.from(saved()));
  const isLong = () => chars().length > MAX_DESCRIPTION_PREVIEW_CHARS;
  const collapsed = () => `${chars().slice(0, MAX_DESCRIPTION_PREVIEW_CHARS).join("")}…`;
  const visible = () => (isLong() && !expanded() ? collapsed() : saved());
  const draft = () => props.controller.descriptionDraft(props.project.id, saved());
  const editing = () => props.controller.descriptionEditing();

  createEffect(
    () => props.project.id,
    () => {
      setExpanded(false);
      setSaving(false);
    },
  );

  createEffect(
    () => (editing() ? textareaEl() : null),
    (el) => {
      if (!el) return;
      const focus = () => {
        if (!editing() || textareaEl() !== el) return;
        el.focus();
        const end = el.value.length;
        try {
          el.setSelectionRange(end, end);
        } catch {
          // Some input types/contexts don't support selection.
        }
      };
      focus();
      queueMicrotask(focus);
      if (typeof requestAnimationFrame !== "undefined") requestAnimationFrame(focus);
    },
  );

  function startEditing() {
    if (editing() || saving()) return;
    props.controller.beginDescriptionEdit();
  }

  function cancelEdit() {
    if (saving()) return;
    props.controller.clearDescriptionDraft(props.project.id);
    props.controller.setDescriptionEditing(false);
  }

  function dismissEdit() {
    if (saving()) return;
    // Blurring keeps the draft in the shared client state; the saved description stays visible
    // in read-only mode until the user saves the draft.
    props.controller.setDescriptionEditing(false);
  }

  async function save() {
    if (saving()) return;
    const id = props.project.id;
    const next = props.controller.descriptionDraft(id, saved()).trim();
    if (next === saved()) {
      props.controller.clearDescriptionDraft(id);
      props.controller.setDescriptionEditing(false);
      return;
    }
    setSaving(true);
    try {
      await props.controller.update({ description: next });
      props.controller.clearDescriptionDraft(id);
      props.controller.setDescriptionEditing(false);
      setExpanded(false);
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Show
      when={editing()}
      fallback={
        <Show
          when={saved()}
          fallback={
            <span
              data-project-description=""
              data-project-description-empty=""
              title="Double-click to add a description"
              onDblClick={startEditing}
              class="block cursor-text text-xs text-muted-foreground select-none"
            >
              Add a description…
            </span>
          }
        >
          <div data-project-description="" class="min-w-0 text-xs leading-relaxed">
            <span
              data-project-description-text=""
              title={saved()}
              onDblClick={startEditing}
              class="cursor-text whitespace-pre-wrap break-words text-foreground select-none"
            >
              {visible()}
            </span>
            <Show when={isLong()}>
              <button
                type="button"
                data-project-description-more=""
                aria-expanded={expanded() ? "true" : "false"}
                onClick={() => setExpanded((value) => !value)}
                class="ml-1 inline cursor-pointer touch-manipulation text-[11px] font-medium text-action hover:underline pointer-coarse:py-1"
              >
                {expanded() ? "Show less" : "Show more"}
              </button>
            </Show>
          </div>
        </Show>
      }
    >
      <div
        ref={(el) => {
          editorEl = el;
        }}
        data-project-description-editor=""
        class="space-y-1.5"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            cancelEdit();
          } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void save();
          }
        }}
      >
        <textarea
          ref={setTextareaEl}
          aria-label="Project description"
          data-project-description-input=""
          rows={3}
          placeholder="Add a short description…"
          value={draft()}
          onInput={(e) => props.controller.setDescriptionDraft(props.project.id, e.currentTarget.value)}
          onBlur={(e) => {
            const next = e.relatedTarget as Node | null;
            if (next && editorEl?.contains(next)) return;
            dismissEdit();
          }}
          class={TEXTAREA_CLS}
        />
        <div class="flex items-center justify-end gap-1.5">
          <button
            type="button"
            data-project-description-cancel=""
            disabled={saving()}
            onPointerDown={(e) => e.preventDefault()}
            onClick={cancelEdit}
            class="inline-flex h-7 cursor-pointer touch-manipulation items-center justify-center rounded-md px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground active:bg-accent disabled:pointer-events-none disabled:opacity-50 pointer-coarse:h-8"
          >
            Cancel
          </button>
          <button
            type="button"
            data-project-description-save=""
            data-project-save=""
            disabled={saving()}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => void save()}
            class="inline-flex h-7 cursor-pointer touch-manipulation items-center justify-center gap-1.5 rounded-md bg-action px-2.5 text-xs font-medium text-action-foreground shadow-xs transition-colors hover:bg-action-hover active:bg-action-hover disabled:pointer-events-none disabled:opacity-50 pointer-coarse:h-8"
          >
            {saving() ? (
              <>
                <LeashLoader class="h-4 w-4" /> Saving…
              </>
            ) : (
              "Save"
            )}
          </button>
        </div>
      </div>
    </Show>
  );
}
