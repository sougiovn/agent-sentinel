import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { useToasts } from "../../app/toasts";
import { UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { RoomMessage, RoomSummary } from "../../daemon/generated/protocol";
import { upsertRoom } from "../../daemon/state";
import { useHotkeys } from "../../hooks/useHotkeys";
import { prepareImageForPrompt, type PreparedPromptImage } from "../../lib/image";
import { applyMentionAutocomplete, botColorStyle, ensureMentionPrefix, findActiveMentionToken } from "../../lib/mentions";
import { mentionSuggestions, roomTargetHandles } from "./mentions";
import { senderLabel } from "./RoomMessageBubble";

const MAX_IMAGES = 8;

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The room's prompt box: `@` autocomplete over the members (and `@all`), one-tap mention chips,
 * the reply banner and image attachments. The message goes out with the handles it mentions as
 * `target_handles`.
 */
export function RoomComposer(props: {
  room: RoomSummary;
  replyTo: RoomMessage | null;
  onCancelReply: () => void;
  onOpenImage: (url: string) => void;
  /** Before a message goes out, so the log can stick to the bottom. */
  onSend?: () => void;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [text, setText] = createSignal("");
  const [cursor, setCursor] = createSignal(0);
  const [images, setImages] = createSignal<PreparedPromptImage[]>([]);
  const [attaching, setAttaching] = createSignal(false);
  const [sending, setSending] = createSignal(false);
  const [stopping, setStopping] = createSignal(false);
  const [highlight, setHighlight] = createSignal(0);
  let textareaEl: HTMLTextAreaElement | undefined;
  let fileInputEl: HTMLInputElement | undefined;

  const members = () => props.room.members;
  const token = createMemo(() => findActiveMentionToken(text(), cursor()));
  const suggestions = createMemo(() => mentionSuggestions(members(), token()?.query ?? null));
  const hasDraft = () => text().trim().length > 0 || images().length > 0;
  const busy = () => Boolean(props.room.active_handle) || props.room.queued_handles.length > 0;

  createEffect(
    () => suggestions().length,
    () => void setHighlight(0),
  );

  function autoResize() {
    if (!textareaEl) return;
    textareaEl.style.height = "auto";
    textareaEl.style.height = `${Math.min(textareaEl.scrollHeight, 132)}px`;
  }

  function focusAt(pos: number) {
    queueMicrotask(() => {
      if (!textareaEl) return;
      textareaEl.value = text();
      autoResize();
      textareaEl.focus();
      textareaEl.setSelectionRange(pos, pos);
    });
  }

  // Replying to a bot tags it, so the reply wakes that bot.
  createEffect(
    () => props.replyTo,
    (msg) => {
      if (!msg) return;
      if (msg.sender_kind === "bot" && msg.sender_handle) {
        const next = ensureMentionPrefix(text(), msg.sender_handle);
        setText(next);
        setCursor(next.length);
        focusAt(next.length);
      } else {
        focusAt(text().length);
      }
    },
  );

  function pickMention(handle: string) {
    const tok = token();
    if (tok) {
      const applied = applyMentionAutocomplete(text(), tok, handle);
      setText(applied.text);
      setCursor(applied.cursorPos);
      focusAt(applied.cursorPos);
    } else {
      const next = ensureMentionPrefix(text(), handle);
      setText(next);
      setCursor(next.length);
      focusAt(next.length);
    }
  }

  async function addImageFiles(files: File[]) {
    if (files.length === 0) return;
    const available = MAX_IMAGES - images().length;
    if (available <= 0) {
      toasts.error(`Maximum ${MAX_IMAGES} images per message.`);
      return;
    }
    setAttaching(true);
    try {
      const prepared: PreparedPromptImage[] = [];
      for (const file of files.slice(0, available)) prepared.push(await prepareImageForPrompt(file));
      setImages((prev) => [...prev, ...prepared]);
    } catch (err) {
      toasts.error(err instanceof Error ? err.message : "Failed to attach image");
    } finally {
      setAttaching(false);
    }
  }

  function onPaste(e: ClipboardEvent) {
    const files: File[] = [];
    for (const item of Array.from(e.clipboardData?.items ?? [])) {
      if (!item.type.startsWith("image/")) continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (files.length > 0) {
      e.preventDefault();
      void addImageFiles(files);
    }
  }

  async function send() {
    const body = text().trim();
    const imgs = images();
    const reply = props.replyTo;
    if ((!body && imgs.length === 0) || sending() || attaching()) return;
    setSending(true);
    setText("");
    setCursor(0);
    setImages([]);
    props.onCancelReply();
    if (textareaEl) {
      textareaEl.value = "";
      textareaEl.style.height = "auto";
    }
    props.onSend?.();
    try {
      await daemon.api.sendRoomMessage(props.room.id, {
        text: body,
        images: imgs.map(({ data_b64, mime_type, name }) => ({ data_b64, mime_type, name })),
        reply_to_msg_id: reply?.id ?? null,
        target_handles: roomTargetHandles(body, members()),
      });
    } catch (err) {
      setText(body);
      setImages(imgs);
      toasts.error(message(err));
    } finally {
      setSending(false);
    }
  }

  async function stopAll() {
    setStopping(true);
    try {
      const room = await daemon.api.stopRoom(props.room.id);
      daemon.update((d) => upsertRoom(d, room));
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setStopping(false);
    }
  }

  useHotkeys([
    { combo: "mod+enter", allowInEditable: true, when: (e) => e.target === textareaEl, handler: () => void send() },
  ]);

  function onKeyDown(e: KeyboardEvent) {
    const list = suggestions();
    if (list.length === 0) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setHighlight((i) => (i + step + list.length) % list.length);
    } else if ((e.key === "Enter" && !e.metaKey && !e.ctrlKey) || e.key === "Tab") {
      const item = list[highlight()];
      if (!item) return;
      e.preventDefault();
      pickMention(item.handle);
    }
  }

  const syncCursor = (el: HTMLTextAreaElement) => setCursor(el.selectionStart ?? el.value.length);

  return (
    <div data-room-composer="" class="safe-bottom-composer relative shrink-0 border-t border-border bg-card px-2.5 pt-2">
      <div class="relative mx-auto w-full max-w-4xl space-y-2">
        <Show when={suggestions().length > 0}>
          <div
            data-mention-autocomplete=""
            role="listbox"
            class="absolute bottom-full left-2.5 right-2.5 z-30 mb-1.5 max-h-52 space-y-1 overflow-y-auto rounded-xl border border-border bg-popover p-1.5 shadow-2xl lg:right-auto lg:w-80"
          >
            <For each={suggestions()} keyed={(s) => s.handle}>
              {(item, index) => (
                <button
                  type="button"
                  role="option"
                  aria-selected={highlight() === index() ? "true" : "false"}
                  data-mention-choice={item().handle}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pickMention(item().handle)}
                  class={[
                    "flex w-full cursor-pointer touch-manipulation items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-accent active:bg-accent",
                    highlight() === index() ? "bg-accent" : "",
                  ].join(" ")}
                >
                  <span class="shrink-0 text-base">{item().avatar}</span>
                  <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-1.5 text-xs">
                      <span class={`font-mono font-semibold ${botColorStyle(item().color).text}`}>@{item().handle}</span>
                      <span class="truncate font-medium text-foreground">{item().name}</span>
                    </div>
                    <Show when={item().role}>
                      <div class="truncate text-[11px] text-muted-foreground">{item().role}</div>
                    </Show>
                  </div>
                </button>
              )}
            </For>
          </div>
        </Show>

        <Show when={members().length > 0}>
          <div class="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5">
            <For each={members()} keyed={(m) => m.handle}>
              {(member) => (
                <button
                  type="button"
                  data-quick-mention={member().handle}
                  onClick={() => pickMention(member().handle)}
                  class={`inline-flex shrink-0 cursor-pointer touch-manipulation items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[11px] transition-colors hover:opacity-90 active:opacity-80 ${botColorStyle(member().color).badge}`}
                >
                  <span>{member().avatar}</span>
                  <span>@{member().handle}</span>
                </button>
              )}
            </For>
            <Show when={members().length > 1}>
              <button
                type="button"
                data-quick-mention="all"
                onClick={() => pickMention("all")}
                class="inline-flex shrink-0 cursor-pointer touch-manipulation items-center gap-1 rounded-full border border-border bg-secondary px-2 py-0.5 font-mono text-[11px] text-muted-foreground hover:text-foreground active:text-foreground"
              >
                @all
              </button>
            </Show>
          </div>
        </Show>

        <Show when={props.replyTo}>
          {(r) => (
            <div data-reply-banner={r().id} class="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/35 bg-background px-2.5 py-1.5 text-xs">
              <div class="min-w-0 truncate text-muted-foreground">
                <span class="mr-1 text-emerald-400">↩</span>
                <span class="mr-1.5 font-mono font-semibold text-foreground">{senderLabel(r())}</span>
                <span>{r().text}</span>
              </div>
              <button
                type="button"
                onClick={() => props.onCancelReply()}
                class="shrink-0 cursor-pointer px-1 text-xs text-muted-foreground hover:text-foreground active:text-foreground"
                aria-label="Cancel reply"
              >
                ✕
              </button>
            </div>
          )}
        </Show>

        <Show when={images().length > 0}>
          <div class="no-scrollbar flex items-center gap-2 overflow-x-auto pb-0.5">
            <For each={images()} keyed={(img) => img.id}>
              {(img) => (
                <div class="relative shrink-0">
                  <button
                    type="button"
                    onClick={() => props.onOpenImage(img().previewUrl)}
                    class="block h-14 w-14 cursor-pointer overflow-hidden rounded-lg border border-border bg-background"
                    aria-label="Preview image"
                  >
                    <img src={img().previewUrl} alt={img().name ?? "Attachment"} class="h-full w-full object-cover" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setImages((prev) => prev.filter((x) => x.id !== img().id))}
                    class="absolute -right-1.5 -top-1.5 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full border border-border bg-zinc-900 text-[10px] font-bold text-zinc-100"
                    aria-label="Remove image"
                  >
                    ✕
                  </button>
                </div>
              )}
            </For>
          </div>
        </Show>

        <input
          ref={fileInputEl}
          type="file"
          accept="image/*"
          multiple
          onChange={(e) => {
            const input = e.currentTarget;
            const files = input.files ? Array.from(input.files) : [];
            input.value = "";
            void addImageFiles(files);
          }}
          class="hidden"
        />

        <div class="flex min-w-0 items-end gap-2">
          <button
            type="button"
            disabled={sending() || attaching() || images().length >= MAX_IMAGES}
            onClick={() => fileInputEl?.click()}
            class="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-input bg-background text-muted-foreground hover:text-foreground active:bg-accent active:text-foreground disabled:opacity-45 pointer-fine:h-9 pointer-fine:w-9"
            aria-label="Attach image"
            title="Attach image or screenshot"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              class="h-5 w-5"
              aria-hidden="true"
            >
              <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
              <circle cx="8.5" cy="8.5" r="1.5" />
              <polyline points="21 15 16 10 5 21" />
            </svg>
          </button>

          <textarea
            ref={textareaEl}
            rows={1}
            value={text()}
            data-room-input=""
            onPaste={onPaste}
            onInput={(e) => {
              setText(e.currentTarget.value);
              syncCursor(e.currentTarget);
              autoResize();
            }}
            onClick={(e) => syncCursor(e.currentTarget)}
            onKeyUp={(e) => syncCursor(e.currentTarget)}
            onKeyDown={onKeyDown}
            placeholder="Message the room (@bot)…"
            title="⌘/Ctrl+Enter to send"
            class="max-h-36 min-w-0 flex-1 resize-none rounded-xl border border-input bg-background px-3 py-2.5 text-[16px] leading-snug text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring pointer-fine:py-2 pointer-fine:text-xs"
          />

          <UiButton class="h-11 rounded-xl px-4 pointer-fine:h-9" disabled={sending() || attaching() || !hasDraft()} onClick={() => void send()}>
            {sending() ? "…" : "Send"}
          </UiButton>
          <Show when={busy()}>
            <button
              type="button"
              disabled={stopping()}
              onClick={() => void stopAll()}
              class="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-destructive text-destructive-foreground hover:bg-red-600 active:bg-red-600 disabled:opacity-45 pointer-fine:h-9 pointer-fine:w-9"
              aria-label="Stop all room bots"
              title="Stop all room bots"
            >
              <span class="block h-3.5 w-3.5 rounded-[3px] bg-current" aria-hidden="true" />
            </button>
          </Show>
        </div>
      </div>
    </div>
  );
}
