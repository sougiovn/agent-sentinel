import { For, Show, createEffect, createMemo, createSignal, onSettled, untrack } from "solid-js";
import { useToasts } from "../../app/toasts";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { PromptFileChip } from "../../components/PromptFileChips";
import { LeashIcon } from "../../components/LeashIcon";
import { useDaemon } from "../../daemon/context";
import type { AgentCommandInfo, QueuedPrompt, SessionSummary } from "../../daemon/generated/protocol";
import { upsertSession } from "../../daemon/state";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { useComposerAttachments } from "../../hooks/useComposerAttachments";
import { useHotkeys } from "../../hooks/useHotkeys";
import { ATTACH_ACCEPT, MAX_PENDING_FILES, MAX_PENDING_IMAGES } from "../../lib/attachments";
import { composerDraftKey, readDraftText, writeDraftText } from "../../lib/composer-drafts";
import { promptImageDataUrl } from "../../lib/image";
import { applySlashCommand, filterSlashCommands, findSlashCommandToken } from "../../lib/slash-commands";
import { leashPromptLabel } from "../../lib/timeline";
import { ComposerControls } from "./ComposerControls";
import type { sessionModel } from "./SessionInfo";
import { SlashCommandMenu } from "./SlashCommandMenu";
import type { SessionControls } from "./useSessionControls";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The queued follow-ups tray, attachments and the floating prompt capsule. */
export function Composer(props: {
  session: SessionSummary;
  queue: QueuedPrompt[];
  controls: SessionControls;
  model: ReturnType<typeof sessionModel>;
  onOpenImage: (url: string) => void;
  /** Before a prompt goes out, so the timeline can stick to the bottom. */
  onSend?: () => void;
  onFocus?: () => void;
  /** Shift+Tab in the prompt box; without it Shift+Tab moves focus as usual. */
  onShiftTab?: () => void;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const bp = useBreakpoint();
  const sessionId = () => props.session.id;
  const draftKey = createMemo(() => composerDraftKey(daemon.activeHost(), "session", sessionId()));
  const attachments = useComposerAttachments(draftKey);
  const [text, setTextSignal] = createSignal(untrack(() => readDraftText(draftKey())));
  const [sending, setSending] = createSignal(false);
  const [cancelling, setCancelling] = createSignal(false);
  const [queueBusy, setQueueBusy] = createSignal(false);
  const [textareaFocused, setTextareaFocused] = createSignal(false);
  const [selectOpen, setSelectOpen] = createSignal(false);
  const [cursor, setCursor] = createSignal(-1);
  const [commandActive, setCommandActive] = createSignal(0);
  const [commandDismissed, setCommandDismissed] = createSignal(false);
  const [commandsLoading, setCommandsLoading] = createSignal(false);
  const [commandsFailed, setCommandsFailed] = createSignal(false);
  let commandsRequestedFor = "";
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
    setCursor(-1);
    setCommandDismissed(false);
    queueMicrotask(autoResize);
  });

  onSettled(() => {
    if (untrack(text).length > 0) queueMicrotask(autoResize);
  });
  const turnActive = createMemo(() => ["running", "waiting_approval", "starting"].includes(props.session.status));
  const canStop = createMemo(() => props.session.status === "running" || props.session.status === "waiting_approval");
  const hasDraft = createMemo(
    () => text().trim().length > 0 || attachments.images().length > 0 || attachments.files().length > 0,
  );
  // Desktop always shows the controls row; narrow screens collapse to one line when empty.
  const expanded = createMemo(() => bp.isWide() || hasDraft() || selectOpen());
  const commandToken = createMemo(() => findSlashCommandToken(text(), cursor()));
  const commandMatches = createMemo(() =>
    filterSlashCommands(props.session.available_commands ?? [], commandToken()?.query ?? ""),
  );
  const commandMenuOpen = createMemo(() => commandToken() !== null && !commandDismissed());
  // Stop takes the button only while the turn runs and the user is not composing:
  // focusing the box or having a draft brings the arrow back (the prompt queues).
  const showStop = createMemo(
    () => canStop() && !textareaFocused() && !hasDraft() && !sending(),
  );

  createEffect(
    () => commandToken()?.query,
    () => {
      setCommandActive(0);
      setCommandDismissed(false);
    },
  );
  createEffect(
    () => commandMatches().length,
    (len) => {
      if (untrack(commandActive) >= len) setCommandActive(Math.max(0, len - 1));
    },
  );
  // A session restored without a worker has no commands yet: start it when the user asks for
  // the `/` list, rather than spawning agents just for opening a chat.
  createEffect(commandMenuOpen, (open) => {
    if (!open) return;
    if ((props.session.available_commands?.length ?? 0) > 0) return;
    if (commandsRequestedFor === sessionId()) return;
    commandsRequestedFor = sessionId();
    setCommandsLoading(true);
    setCommandsFailed(false);
    void daemon.api
      .refreshSessionCommands(sessionId())
      .then((updated) => daemon.update((d) => upsertSession(d, updated)))
      .catch(() => setCommandsFailed(true))
      .finally(() => setCommandsLoading(false));
  });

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

  const syncCursor = (el: HTMLTextAreaElement) => setCursor(el.selectionStart ?? el.value.length);

  // Selecting only inserts the command; the user adds arguments and sends it themselves.
  function pickCommand(command: AgentCommandInfo) {
    const token = commandToken();
    if (!token) return;
    const applied = applySlashCommand(text(), token, command.name, command.kind === "skill");
    setText(applied.text);
    setCursor(applied.cursorPos);
    setCommandDismissed(false);
    focusAt(applied.cursorPos);
  }

  function onComposerKeyDown(e: KeyboardEvent) {
    if (e.isComposing || !commandMenuOpen()) return;
    const matches = commandMatches();
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !e.altKey && !e.ctrlKey && !e.metaKey) {
      if (matches.length === 0) return;
      e.preventDefault();
      e.stopPropagation();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setCommandActive((i) => (i + step + matches.length) % matches.length);
    } else if (
      (e.key === "Enter" || e.key === "Tab") &&
      !e.shiftKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey
    ) {
      const command = matches[commandActive()];
      if (!command) return;
      e.preventDefault();
      e.stopPropagation();
      pickCommand(command);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setCommandDismissed(true);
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
    if ((!body && imgs.length === 0 && fs.length === 0) || sending() || attachments.attaching()) return;
    setSending(true);
    setText("");
    setCursor(-1);
    setCommandDismissed(false);
    attachments.clear();
    if (textareaEl) {
      textareaEl.value = "";
      textareaEl.style.height = "auto";
    }
    props.onSend?.();
    try {
      await daemon.api.sendPrompt(sessionId(), {
        text: body,
        images: imgs.map(({ data_b64, mime_type, name }) => ({ data_b64, mime_type, name })),
        files: fs.map(({ data_b64, mime_type, name, size }) => ({ data_b64, mime_type, name, size })),
      });
      // The turn is now the active thing; release the box so stop takes the button.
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

  useHotkeys([
    { combo: "mod+enter", allowInEditable: true, when: (e) => e.target === textareaEl, handler: () => void send() },
    {
      combo: "shift+tab",
      allowInEditable: true,
      when: (e) => e.target === textareaEl && props.onShiftTab !== undefined,
      handler: () => props.onShiftTab?.(),
    },
  ]);

  async function cancelTurn() {
    setCancelling(true);
    try {
      await daemon.api.cancelTurn(sessionId());
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setCancelling(false);
    }
  }

  async function queueAction(run: () => Promise<unknown>) {
    setQueueBusy(true);
    try {
      await run();
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setQueueBusy(false);
    }
  }

  // Takes a queued prompt back into the box to edit it.
  const editQueued = (item: QueuedPrompt) =>
    queueAction(async () => {
      await daemon.api.removeQueuedPrompt(sessionId(), item.id);
      setText((prev) => (!prev.trim() ? item.text : !item.text.trim() ? prev : `${item.text}\n${prev}`));
      if (item.images?.length) {
        const restored = item.images.map((img, idx) => ({
          ...img,
          id: `restored-${item.id}-${idx}-${Date.now()}`,
          previewUrl: promptImageDataUrl(img),
        }));
        attachments.setImages((prev) => [...restored, ...prev].slice(0, MAX_PENDING_IMAGES));
      }
      if (item.files?.length) {
        const restored = item.files
          .filter((file) => file.data_b64)
          .map((file, idx) => ({
            ...file,
            data_b64: file.data_b64 ?? "",
            id: `restored-${item.id}-${idx}-${Date.now()}`,
          }));
        attachments.setFiles((prev) => [...restored, ...prev].slice(0, MAX_PENDING_FILES));
      }
      queueMicrotask(() => {
        autoResize();
        textareaEl?.focus();
      });
    });

  return (
    <>
      <div class="safe-bottom-composer shrink-0 px-2.5 pt-1">
        <div class="mx-auto w-full max-w-3xl space-y-2">
          <Show when={props.queue.length > 0}>
            <div
              data-prompt-queue=""
              class="scroll-touch max-h-40 overflow-y-auto rounded-2xl border border-accent-gold/40 bg-popover/95 p-2 shadow-lg lg:rounded-xl"
            >
              <div class="space-y-1.5">
                <div class="flex items-center justify-between gap-2 px-0.5">
                  <div class="flex items-center gap-1.5 text-[11px] font-medium text-action">
                    <span class="h-1.5 w-1.5 rounded-full bg-accent-gold" />
                    <span data-queue-label="">
                      {turnActive() ? `Queued (${props.queue.length})` : `Queue paused (${props.queue.length})`}
                    </span>
                  </div>
                  <div class="flex items-center gap-1.5">
                    <Show when={!turnActive()}>
                      <button
                        type="button"
                        disabled={queueBusy()}
                        onClick={() => void queueAction(() => daemon.api.drainPromptQueue(sessionId()))}
                        class="flex cursor-pointer items-center gap-1 rounded-full border border-action/40 bg-action/15 px-2.5 py-1 text-[11px] font-semibold text-action hover:bg-action/25 active:bg-action/25 disabled:opacity-45"
                      >
                        <PhosphorIcon name="play" class="h-3 w-3" /> Run next
                      </button>
                    </Show>
                    <button
                      type="button"
                      disabled={queueBusy()}
                      onClick={() => void queueAction(() => daemon.api.clearPromptQueue(sessionId()))}
                      class="cursor-pointer rounded-full border border-border bg-card px-2.5 py-1 text-[11px] text-muted-foreground hover:text-foreground active:bg-accent active:text-foreground disabled:opacity-45"
                    >
                      Clear
                    </button>
                  </div>
                </div>
                <div class="space-y-1">
                  <For each={props.queue} keyed={(q) => q.id}>
                    {(item, idx) => (
                      <div
                        data-queued-prompt={item().id}
                        class="flex items-center gap-2 rounded-2xl border border-border/80 bg-card px-2.5 py-1.5"
                      >
                        <span class="shrink-0 font-mono text-[10px] font-semibold text-action">#{idx() + 1}</span>
                        <div class="min-w-0 flex-1">
                          <Show when={leashPromptLabel(item().source)}>
                            {(label) => (
                              <div data-queued-source={item().source} class="mb-0.5 flex items-center gap-1 text-[10px]">
                                <LeashIcon class="h-3.5 w-3.5" />
                                <span class="font-semibold text-status-running">Leash</span>
                                <span class="truncate text-muted-foreground">· {label()}</span>
                              </div>
                            )}
                          </Show>
                          <div class="line-clamp-2 break-words text-xs leading-snug text-foreground">
                            {item().text.trim() || "(attachment)"}
                          </div>
                          <Show when={(item().images?.length ?? 0) > 0}>
                            <div class="mt-0.5 text-[10px] text-muted-foreground">
                              <PhosphorIcon name="image" class="mr-1 inline h-3 w-3" /> {item().images!.length} image
                              {item().images!.length === 1 ? "" : "s"}
                            </div>
                          </Show>
                          <Show when={(item().files?.length ?? 0) > 0}>
                            <div class="mt-1 flex flex-wrap gap-1">
                              <For each={item().files ?? []}>
                                {(file) => <PromptFileChip file={file} />}
                              </For>
                            </div>
                          </Show>
                        </div>
                        <div class="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            disabled={queueBusy()}
                            onClick={() => void editQueued(item())}
                            class="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-border/80 bg-background text-xs text-muted-foreground hover:text-foreground active:bg-accent disabled:opacity-45"
                            aria-label="Edit queued prompt"
                            title="Move back to the composer to edit"
                          >
                            <PhosphorIcon name="arrow-u-up-left" class="h-4 w-4" />
                          </button>
                          <button
                            type="button"
                            disabled={queueBusy()}
                            onClick={() => void queueAction(() => daemon.api.removeQueuedPrompt(sessionId(), item().id))}
                            class="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-border/80 bg-background text-xs text-muted-foreground hover:text-status-error active:bg-status-error/15 active:text-status-error disabled:opacity-45"
                            aria-label="Remove queued prompt"
                            title="Remove from queue"
                          >
                            <PhosphorIcon name="x" class="h-4 w-4" />
                          </button>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              </div>
            </div>
          </Show>

          <div class="relative isolate">
            <SlashCommandMenu
              open={commandMenuOpen()}
              commands={commandMatches()}
              query={commandToken()?.query ?? ""}
              active={commandActive()}
              loading={commandsLoading()}
              failed={commandsFailed()}
              wide={bp.isWide()}
              onPick={pickCommand}
              onHover={setCommandActive}
            />

            <div
              data-composer-surface=""
              class={[
                "relative z-20 overflow-hidden border border-border bg-card shadow-2xl transition-colors focus-within:border-ring/60",
                bp.isWide() ? "rounded-[10px]" : "rounded-[28px]",
              ].join(" ")}
            >
              <input
                ref={fileInputEl}
                type="file"
                accept={ATTACH_ACCEPT}
                multiple
                data-attach-input=""
                onChange={(e) => {
                  const input = e.currentTarget;
                  const selected = input.files ? Array.from(input.files) : [];
                  input.value = "";
                  void attachments.add(selected);
                }}
                class="hidden"
              />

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
                          <img
                            src={img().previewUrl}
                            alt={img().name ?? "Attachment preview"}
                            class="h-full w-full object-cover"
                          />
                        </button>
                        <button
                          type="button"
                          onClick={() => attachments.removeImage(img().id)}
                          class="absolute -right-1.5 -top-1.5 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full border border-border bg-popover text-[10px] font-bold text-foreground shadow-sm active:bg-accent"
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
                  "grid min-w-0 items-center gap-1 px-2 lg:px-2.5",
                  expanded()
                    ? "grid-cols-[auto_minmax(0,1fr)_auto] grid-rows-[auto_auto] pb-2 lg:pb-2.5"
                    : "grid-cols-[auto_minmax(0,1fr)_auto] py-1",
                ].join(" ")}
              >
                <button
                  type="button"
                  disabled={sending() || attachments.attaching()}
                  onClick={() => fileInputEl?.click()}
                  class={[
                    "flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full text-foreground/80 hover:bg-accent hover:text-foreground active:bg-accent disabled:opacity-40 pointer-fine:h-9 pointer-fine:w-9",
                    expanded() ? "col-start-1 row-start-2" : "col-start-1 row-start-1",
                  ].join(" ")}
                  aria-label="Attach image or text file"
                  title="Attach image or text file"
                >
                  <Show when={!attachments.attaching()} fallback={<span class="font-mono text-xs">…</span>}>
                    <PhosphorIcon name="plus" class="h-6 w-6" />
                  </Show>
                </button>

                <textarea
                  ref={textareaEl}
                  rows={1}
                  value={text()}
                  data-prompt-input=""
                  aria-autocomplete="list"
                  aria-expanded={commandMenuOpen() ? "true" : "false"}
                  aria-controls={commandMenuOpen() ? "slash-command-menu" : undefined}
                  aria-activedescendant={
                    commandMenuOpen() && commandMatches().length > 0
                      ? `slash-command-${commandActive()}`
                      : undefined
                  }
                  onFocus={() => {
                    setTextareaFocused(true);
                    props.onFocus?.();
                  }}
                  onBlur={() => setTextareaFocused(false)}
                  onPaste={onPaste}
                  onKeyDown={onComposerKeyDown}
                  onKeyUp={(e) => syncCursor(e.currentTarget)}
                  onClick={(e) => syncCursor(e.currentTarget)}
                  onSelect={(e) => syncCursor(e.currentTarget)}
                  onInput={(e) => {
                    const value = e.currentTarget.value;
                    setText(value);
                    setCursor(e.currentTarget.selectionStart ?? value.length);
                    setCommandDismissed(false);
                    autoResize();
                  }}
                  placeholder="Message"
                  title="Send prompt"
                  class={[
                    "block max-h-36 min-w-0 w-full resize-none bg-transparent text-[16px] leading-snug text-foreground placeholder:text-muted-foreground focus:outline-none pointer-fine:text-[13px]",
                    expanded()
                      ? "col-span-3 row-start-1 px-2 pt-2 pb-0 lg:pt-3 lg:pb-1"
                      : "col-start-2 row-start-1 px-1 py-2",
                  ].join(" ")}
                />

                <Show when={expanded()}>
                  <div class="col-start-2 row-start-2 min-w-0 overflow-hidden">
                    <ComposerControls
                      session={props.session}
                      controls={props.controls}
                      model={props.model}
                      onSelectOpenChange={setSelectOpen}
                    />
                  </div>
                </Show>

                <Show
                  when={showStop()}
                  fallback={
                    <button
                      type="button"
                      disabled={sending() || attachments.attaching() || !hasDraft()}
                      onClick={() => void send()}
                      class={[
                        "flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full bg-action text-action-foreground hover:bg-action-hover active:bg-action-hover disabled:opacity-40 pointer-fine:h-9 pointer-fine:w-9",
                        expanded() ? "col-start-3 row-start-2" : "col-start-3 row-start-1",
                      ].join(" ")}
                      aria-label={turnActive() ? "Queue prompt" : "Send prompt"}
                      title={turnActive() ? "Queue prompt" : "Send prompt"}
                    >
                      <Show when={!sending()} fallback={<span class="font-mono text-xs">…</span>}>
                        <PhosphorIcon name="arrow-up" class="h-5 w-5" />
                      </Show>
                    </button>
                  }
                >
                  <button
                    type="button"
                    disabled={cancelling()}
                    onClick={() => void cancelTurn()}
                    class={[
                      "flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full bg-status-error text-white hover:bg-status-error/90 active:bg-status-error/85 disabled:opacity-40 pointer-fine:h-9 pointer-fine:w-9",
                      expanded() ? "col-start-3 row-start-2" : "col-start-3 row-start-1",
                    ].join(" ")}
                    aria-label="Stop current turn"
                    title="Stop current turn"
                  >
                    <Show when={!cancelling()} fallback={<span class="font-mono text-xs">…</span>}>
                      <span class="block h-3.5 w-3.5 rounded-[3px] bg-current" aria-hidden="true" />
                    </Show>
                  </button>
                </Show>
              </div>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
