import { For, Show, createEffect, createMemo, createSignal, onSettled, untrack } from "solid-js";
import { useToasts } from "../../app/toasts";
import { LeashLoader } from "../../components/LeashLoader";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { PromptFileChip } from "../../components/PromptFileChips";
import { useDaemon } from "../../daemon/context";
import type { RoomMessage, RoomSummary } from "../../daemon/generated/protocol";
import { upsertRoom } from "../../daemon/state";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { useComposerAttachments } from "../../hooks/useComposerAttachments";
import { useHotkeys } from "../../hooks/useHotkeys";
import { ATTACH_ACCEPT } from "../../lib/attachments";
import { composerDraftKey, readDraftText, writeDraftText } from "../../lib/composer-drafts";
import { applyMentionAutocomplete, botColorStyle, ensureMentionPrefix, findActiveMentionToken } from "../../lib/mentions";
import { mentionSuggestions, roomTargetHandles } from "./mentions";
import { senderLabel } from "./RoomMessageBubble";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The room's prompt capsule: `@` autocomplete over the members (and `@all`), one-tap mention
 * chips, the reply banner and image or text-file attachments. The message goes out with the
 * handles it mentions as `target_handles`.
 */
export function RoomComposer(props: {
  room: RoomSummary;
  hostId?: string;
  replyTo: RoomMessage | null;
  onCancelReply: () => void;
  onOpenImage: (url: string) => void;
  /** Before a message goes out, so the log can stick to the bottom. */
  onSend?: () => void;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const bp = useBreakpoint();
  const hostId = () => props.hostId ?? "local";
  const draftKey = createMemo(() =>
    composerDraftKey({ id: hostId() }, "room", props.room.id),
  );
  const attachments = useComposerAttachments(draftKey);
  const [text, setTextSignal] = createSignal(untrack(() => readDraftText(draftKey())));
  const [cursor, setCursor] = createSignal(0);
  const [sending, setSending] = createSignal(false);
  const [stopping, setStopping] = createSignal(false);
  const [highlight, setHighlight] = createSignal(0);
  const [focused, setFocused] = createSignal(false);
  let textareaEl: HTMLTextAreaElement | undefined;
  let fileInputEl: HTMLInputElement | undefined;

  const setText = (next: string | ((prev: string) => string)) => {
    const resolved = typeof next === "function" ? next(untrack(text)) : next;
    setTextSignal(resolved);
    writeDraftText(untrack(draftKey), resolved);
  };

  let hydratedKey = untrack(draftKey);
  createEffect(draftKey, (key) => {
    if (key === hydratedKey) return;
    hydratedKey = key;
    setTextSignal(readDraftText(key));
    setCursor(0);
    queueMicrotask(autoResize);
  });

  onSettled(() => {
    if (untrack(text).length > 0) queueMicrotask(autoResize);
  });

  const members = () => props.room.members;
  const token = createMemo(() => findActiveMentionToken(text(), cursor()));
  const suggestions = createMemo(() => mentionSuggestions(members(), token()?.query ?? null));
  const hasDraft = () =>
    text().trim().length > 0 || attachments.images().length > 0 || attachments.files().length > 0;
  const busy = () => Boolean(props.room.active_handle) || props.room.queued_handles.length > 0;
  const expanded = () => hasDraft();
  // Stop takes the button only while the room is busy and the user is not composing.
  const showStop = () => busy() && !focused() && !hasDraft() && !sending();

  createEffect(
    () => suggestions().length,
    () => void setHighlight(0),
  );

  function autoResize() {
    if (!textareaEl) return;
    if (!textareaEl.value) {
      textareaEl.style.height = "";
      return;
    }
    textareaEl.style.height = "auto";
    textareaEl.style.height = `${Math.min(textareaEl.scrollHeight, 132)}px`;
  }

  // The textarea padding changes between the collapsed and expanded layouts, so resize after
  // the layout flips; an empty box returns to its natural one-line height with centered text.
  createEffect(
    () => expanded(),
    () => queueMicrotask(autoResize),
  );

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

  function onPaste(e: ClipboardEvent) {
    const pasted: File[] = [];
    for (const item of Array.from(e.clipboardData?.items ?? [])) {
      if (!item.type.startsWith("image/")) continue;
      const file = item.getAsFile();
      if (file) pasted.push(file);
    }
    if (pasted.length > 0) {
      e.preventDefault();
      void attachments.add(pasted);
    }
  }

  async function send() {
    const body = text().trim();
    const imgs = attachments.images();
    const fs = attachments.files();
    const reply = props.replyTo;
    if ((!body && imgs.length === 0 && fs.length === 0) || sending() || attachments.attaching()) return;
    setSending(true);
    setText("");
    setCursor(0);
    attachments.clear();
    props.onCancelReply();
    if (textareaEl) {
      textareaEl.value = "";
      textareaEl.style.height = "auto";
    }
    props.onSend?.();
    try {
      await daemon.apiFor(hostId()).sendRoomMessage(props.room.id, {
        text: body,
        images: imgs.map(({ data_b64, mime_type, name }) => ({ data_b64, mime_type, name })),
        files: fs.map(({ data_b64, mime_type, name, size }) => ({ data_b64, mime_type, name, size })),
        reply_to_msg_id: reply?.id ?? null,
        target_handles: roomTargetHandles(body, members()),
      });
      // The room's bots are now the active thing; release the box so stop takes the button.
      textareaEl?.blur();
    } catch (err) {
      setText(body);
      attachments.setImages(imgs);
      attachments.setFiles(fs);
      toasts.error(message(err));
    } finally {
      setSending(false);
    }
  }

  async function stopAll() {
    setStopping(true);
    try {
      const room = await daemon.apiFor(hostId()).stopRoom(props.room.id);
      daemon.update((d) => upsertRoom(d, room), hostId());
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
    <div data-room-composer="" class="safe-bottom-composer relative shrink-0 px-2.5 pt-1">
      <div class="relative mx-auto w-full max-w-3xl">
        <Show when={suggestions().length > 0}>
          <div
            data-mention-autocomplete=""
            role="listbox"
            class="absolute bottom-full left-2.5 right-2.5 z-30 mb-1.5 max-h-52 space-y-1 overflow-y-auto rounded-2xl border border-border bg-popover p-1.5 shadow-2xl lg:right-auto lg:w-80"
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
                    "flex w-full cursor-pointer touch-manipulation items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-accent active:bg-accent",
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

        <div
          data-room-surface=""
          class={[
            "overflow-hidden border border-border bg-card shadow-2xl transition-colors focus-within:border-ring/60",
            bp.isWide() ? "rounded-[10px]" : "rounded-[28px]",
          ].join(" ")}
        >
          <input
            ref={fileInputEl}
            type="file"
            accept={ATTACH_ACCEPT}
            multiple
            data-room-attach-input=""
            onChange={(e) => {
              const input = e.currentTarget;
              const selected = input.files ? Array.from(input.files) : [];
              input.value = "";
              void attachments.add(selected);
            }}
            class="hidden"
          />

          <Show when={props.replyTo}>
            {(r) => (
              <div
                data-reply-banner={r().id}
                class="mx-3 mt-3 flex items-center justify-between gap-2 rounded-2xl border border-action/40 bg-background px-2.5 py-1.5 text-xs"
              >
                <div class="min-w-0 truncate text-muted-foreground">
                  <PhosphorIcon name="arrow-u-up-left" class="mr-1 h-3.5 w-3.5 text-action" />
                  <span class="mr-1.5 font-mono font-semibold text-foreground">{senderLabel(r())}</span>
                  <span>{r().text}</span>
                </div>
                <button
                  type="button"
                  onClick={() => props.onCancelReply()}
                  class="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-xs text-muted-foreground hover:bg-accent hover:text-foreground active:bg-accent"
                  aria-label="Cancel reply"
                >
                  <PhosphorIcon name="x" class="h-3 w-3" />
                </button>
              </div>
            )}
          </Show>

          <Show when={expanded() && members().length > 0}>
            <div class="no-scrollbar flex items-center gap-1.5 overflow-x-auto px-3 pt-3">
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

          <Show when={attachments.images().length > 0 || attachments.files().length > 0}>
            <div class="no-scrollbar flex items-start gap-2 overflow-x-auto px-3 pt-3">
              <For each={attachments.images()} keyed={(img) => img.id}>
                {(img) => (
                  <div class="relative shrink-0">
                    <button
                      type="button"
                      onClick={() => props.onOpenImage(img().previewUrl)}
                      class="block h-14 w-14 cursor-pointer overflow-hidden rounded-2xl border border-border bg-background"
                      aria-label="Preview image"
                    >
                      <img src={img().previewUrl} alt={img().name ?? "Attachment"} class="h-full w-full object-cover" />
                    </button>
                    <button
                      type="button"
                      onClick={() => attachments.removeImage(img().id)}
                      class="absolute -right-1.5 -top-1.5 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full border border-border bg-popover text-[10px] font-bold text-foreground"
                      aria-label="Remove image"
                    >
                      <PhosphorIcon name="x" class="h-3 w-3" />
                    </button>
                  </div>
                )}
              </For>
              <For each={attachments.files()}>
                {(file) => (
                  <PromptFileChip
                    file={file}
                    onRemove={(removed) => attachments.removeFile(removed)}
                  />
                )}
              </For>
            </div>
          </Show>

          <div
            class={[
              "grid min-w-0 items-center gap-1 px-2",
              expanded()
                ? "grid-cols-[auto_minmax(0,1fr)_auto] grid-rows-[auto_auto] pb-2"
                : "grid-cols-[auto_minmax(0,1fr)_auto] py-1",
            ].join(" ")}
          >
            <button
              type="button"
              disabled={sending() || attachments.attaching()}
              onClick={() => fileInputEl?.click()}
              class={[
                "flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full text-foreground/80 hover:bg-accent hover:text-foreground active:bg-accent disabled:opacity-40 lg:h-7 lg:w-7 pointer-coarse:h-9 pointer-coarse:w-9",
                expanded() ? "col-start-1 row-start-2" : "col-start-1 row-start-1",
              ].join(" ")}
              aria-label="Attach image or text file"
              title="Attach image or text file"
            >
              <Show
                when={!attachments.attaching()}
                fallback={<LeashLoader class="h-5 w-5 lg:h-4 lg:w-4 pointer-coarse:h-5 pointer-coarse:w-5" />}
              >
                <PhosphorIcon name="plus" class="h-6 w-6 lg:h-4 lg:w-4 pointer-coarse:h-5 pointer-coarse:w-5" />
              </Show>
            </button>

            <textarea
              ref={textareaEl}
              rows={1}
              value={text()}
              data-room-input=""
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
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
              title="Send message"
              class={[
                "block max-h-36 min-w-0 w-full resize-none bg-transparent text-[16px] leading-snug text-foreground placeholder:text-muted-foreground focus:outline-none pointer-fine:text-[13px]",
                expanded()
                  ? "col-span-3 row-start-1 px-2 pt-2 pb-0"
                  : "col-start-2 row-start-1 px-1 py-2",
              ].join(" ")}
            />

            <Show
              when={showStop()}
              fallback={
                <button
                  type="button"
                  disabled={sending() || attachments.attaching() || !hasDraft()}
                  onClick={() => void send()}
                  class={[
                    "flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full bg-action text-action-foreground hover:bg-action-hover active:bg-action-hover disabled:opacity-40 lg:h-7 lg:w-7 pointer-coarse:h-9 pointer-coarse:w-9",
                    expanded() ? "col-start-3 row-start-2" : "col-start-3 row-start-1",
                  ].join(" ")}
                  aria-label="Send room message"
                  title="Send message"
                >
                  <Show
                    when={!sending()}
                    fallback={<LeashLoader class="h-5 w-5 lg:h-4 lg:w-4 pointer-coarse:h-5 pointer-coarse:w-5" />}
                  >
                    <PhosphorIcon name="arrow-up" class="h-5 w-5 lg:h-4 lg:w-4 pointer-coarse:h-5 pointer-coarse:w-5" />
                  </Show>
                </button>
              }
            >
              <button
                type="button"
                disabled={stopping()}
                onClick={() => void stopAll()}
                class={[
                  "flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full bg-status-error text-white hover:bg-status-error/90 active:bg-status-error/85 disabled:opacity-40 lg:h-7 lg:w-7 pointer-coarse:h-9 pointer-coarse:w-9",
                  expanded() ? "col-start-3 row-start-2" : "col-start-3 row-start-1",
                ].join(" ")}
                aria-label="Stop all room bots"
                title="Stop all room bots"
              >
                <Show
                  when={!stopping()}
                  fallback={<LeashLoader class="h-5 w-5 lg:h-4 lg:w-4 pointer-coarse:h-5 pointer-coarse:w-5" />}
                >
                  <span class="block h-3.5 w-3.5 rounded-[3px] bg-current lg:h-2.5 lg:w-2.5 pointer-coarse:h-3.5 pointer-coarse:w-3.5" aria-hidden="true" />
                </Show>
              </button>
            </Show>
          </div>
        </div>
      </div>
    </div>
  );
}
