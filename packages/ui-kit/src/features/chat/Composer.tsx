import { For, Show, createMemo, createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useToasts } from "../../app/toasts";
import { UiButton } from "../../components/primitives";
import { SentinelIcon } from "../../components/SentinelIcon";
import { useDaemon } from "../../daemon/context";
import type { QueuedPrompt, SessionSummary } from "../../daemon/generated/protocol";
import { useHotkeys } from "../../hooks/useHotkeys";
import { agentShortName } from "../../lib/format";
import { prepareImageForPrompt, promptImageDataUrl, type PreparedPromptImage } from "../../lib/image";
import { sentinelPromptLabel } from "../../lib/timeline";

const MAX_PENDING_IMAGES = 8;

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * OpenCode's own icon artwork, not a third-party icon font: `enter` (a return arrow) and `close`
 * from its 20px catalog (v2.2.5, `packages/ui/src/icons/`). Keeping the queue actions on that
 * family makes their weight match.
 */
function QueueActionIcon(props: { name: "enter" | "close" }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" class="h-4 w-4" data-queue-icon={props.name} aria-hidden="true">
      <Show
        when={props.name === "enter"}
        fallback={
          <path
            d="M14.4446 5.55566L5.55566 14.4446M5.55566 5.55566L14.4446 14.4446"
            stroke="currentColor"
            stroke-linejoin="round"
          />
        }
      >
        <path
          d="M5.83333 15.8334L2.5 12.5L5.83333 9.16671M3.33333 12.5H17.9167V4.58337H10"
          stroke="currentColor"
          stroke-linecap="square"
        />
      </Show>
    </svg>
  );
}

function ImageIcon() {
  return (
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
  );
}

/** The queued follow-ups tray, the image attachments and the prompt box. */
export function Composer(props: {
  session: SessionSummary;
  queue: QueuedPrompt[];
  onOpenImage: (url: string) => void;
  /** Before a prompt goes out, so the timeline can stick to the bottom. */
  onSend?: () => void;
  onFocus?: () => void;
  /** Shown under the prompt box (the wide layout's status line). */
  statusLine?: JSX.Element;
  /** Shift+Tab in the prompt box; without it Shift+Tab moves focus as usual. */
  onShiftTab?: () => void;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [text, setText] = createSignal("");
  const [images, setImages] = createSignal<PreparedPromptImage[]>([]);
  const [attaching, setAttaching] = createSignal(false);
  const [sending, setSending] = createSignal(false);
  const [cancelling, setCancelling] = createSignal(false);
  const [queueBusy, setQueueBusy] = createSignal(false);
  let textareaEl: HTMLTextAreaElement | undefined;
  let fileInputEl: HTMLInputElement | undefined;

  const sessionId = () => props.session.id;
  const turnActive = createMemo(() => ["running", "waiting_approval", "starting"].includes(props.session.status));
  const canStop = createMemo(() => props.session.status === "running" || props.session.status === "waiting_approval");
  const hasDraft = createMemo(() => text().trim().length > 0 || images().length > 0);

  function autoResize() {
    if (!textareaEl) return;
    textareaEl.style.height = "auto";
    textareaEl.style.height = `${Math.min(textareaEl.scrollHeight, 132)}px`;
  }

  async function addImageFiles(files: File[]) {
    if (files.length === 0) return;
    const available = MAX_PENDING_IMAGES - images().length;
    if (available <= 0) {
      toasts.error(`Maximum ${MAX_PENDING_IMAGES} images per message.`);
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
    if ((!body && imgs.length === 0) || sending() || attaching()) return;
    setSending(true);
    setText("");
    setImages([]);
    if (textareaEl) {
      textareaEl.value = "";
      textareaEl.style.height = "auto";
    }
    props.onSend?.();
    try {
      await daemon.api.sendPrompt(sessionId(), {
        text: body,
        images: imgs.map(({ data_b64, mime_type, name }) => ({ data_b64, mime_type, name })),
      });
    } catch (err) {
      setText(body);
      setImages(imgs);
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
        setImages((prev) => [...restored, ...prev].slice(0, MAX_PENDING_IMAGES));
      }
      queueMicrotask(() => {
        autoResize();
        textareaEl?.focus();
      });
    });

  return (
    <>
      <Show when={props.queue.length > 0}>
        <div
          data-prompt-queue=""
          class="scroll-touch max-h-40 shrink-0 overflow-y-auto border-t border-sky-500/25 bg-background/95 px-2.5 py-2"
        >
          <div class="mx-auto w-full max-w-4xl space-y-1.5">
            <div class="flex items-center justify-between gap-2 px-0.5">
              <div class="flex items-center gap-1.5 text-[11px] font-medium text-sky-300">
                <span class="h-1.5 w-1.5 rounded-full bg-sky-400" />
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
                    class="cursor-pointer rounded-md border border-sky-500/35 bg-sky-500/15 px-2 py-0.5 text-[11px] font-semibold text-sky-200 hover:bg-sky-500/25 active:bg-sky-500/25 disabled:opacity-45"
                  >
                    ▶ Run next
                  </button>
                </Show>
                <button
                  type="button"
                  disabled={queueBusy()}
                  onClick={() => void queueAction(() => daemon.api.clearPromptQueue(sessionId()))}
                  class="cursor-pointer rounded-md border border-border bg-card px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground active:bg-accent active:text-foreground disabled:opacity-45"
                >
                  Clear
                </button>
              </div>
            </div>
            <div class="space-y-1">
              <For each={props.queue} keyed={(q) => q.id}>
                {(item, idx) => (
                  <div data-queued-prompt={item().id} class="flex items-center gap-2 rounded-xl border border-border/80 bg-card px-2.5 py-1.5">
                    <span class="shrink-0 font-mono text-[10px] font-semibold text-sky-400/90">#{idx() + 1}</span>
                    <div class="min-w-0 flex-1">
                      <Show when={sentinelPromptLabel(item().source)}>
                        {(label) => (
                          <div data-queued-source={item().source} class="mb-0.5 flex items-center gap-1 text-[10px]">
                            <SentinelIcon class="h-3.5 w-3.5" />
                            <span class="font-semibold text-emerald-300">Sentinel</span>
                            <span class="truncate text-muted-foreground">· {label()}</span>
                          </div>
                        )}
                      </Show>
                      <div class="line-clamp-2 break-words text-xs leading-snug text-zinc-200">
                        {item().text.trim() || "(image attachment)"}
                      </div>
                      <Show when={(item().images?.length ?? 0) > 0}>
                        <div class="mt-0.5 text-[10px] text-muted-foreground">
                          🖼 {item().images!.length} image{item().images!.length === 1 ? "" : "s"}
                        </div>
                      </Show>
                    </div>
                    <div class="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={queueBusy()}
                        onClick={() => void editQueued(item())}
                        class="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg border border-border/80 bg-background text-xs text-muted-foreground hover:text-foreground active:bg-accent disabled:opacity-45"
                        aria-label="Edit queued prompt"
                        title="Move back to the composer to edit"
                      >
                        <QueueActionIcon name="enter" />
                      </button>
                      <button
                        type="button"
                        disabled={queueBusy()}
                        onClick={() => void queueAction(() => daemon.api.removeQueuedPrompt(sessionId(), item().id))}
                        class="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg border border-border/80 bg-background text-xs text-muted-foreground hover:text-red-300 active:bg-red-950/70 active:text-red-300 disabled:opacity-45"
                        aria-label="Remove queued prompt"
                        title="Remove from queue"
                      >
                        <QueueActionIcon name="close" />
                      </button>
                    </div>
                  </div>
                )}
              </For>
            </div>
          </div>
        </div>
      </Show>

      <div class="safe-bottom-composer shrink-0 border-t border-border bg-card px-2.5 pt-2">
        <div class="mx-auto w-full max-w-4xl space-y-2">
          <Show when={images().length > 0}>
            <div class="no-scrollbar flex items-center gap-2 overflow-x-auto pb-0.5">
              <For each={images()} keyed={(img) => img.id}>
                {(img) => (
                  <div class="relative shrink-0">
                    <button
                      type="button"
                      onClick={() => props.onOpenImage(img().previewUrl)}
                      class="block h-16 w-16 cursor-pointer overflow-hidden rounded-lg border border-border bg-background"
                      aria-label="Preview image"
                    >
                      <img src={img().previewUrl} alt={img().name ?? "Attachment preview"} class="h-full w-full object-cover" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setImages((prev) => prev.filter((i) => i.id !== img().id))}
                      class="absolute -right-1.5 -top-1.5 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full border border-border bg-zinc-900 text-[10px] font-bold text-zinc-100 shadow-sm active:bg-zinc-700"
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
            data-attach-input=""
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
              disabled={sending() || attaching() || images().length >= MAX_PENDING_IMAGES}
              onClick={() => fileInputEl?.click()}
              class="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-input bg-background text-muted-foreground hover:text-foreground active:bg-accent active:text-foreground disabled:opacity-45 pointer-fine:h-9 pointer-fine:w-9"
              aria-label="Attach image"
              title="Attach image or screenshot"
            >
              <Show when={!attaching()} fallback={<span class="font-mono text-xs">…</span>}>
                <ImageIcon />
              </Show>
            </button>

            <textarea
              ref={textareaEl}
              rows={1}
              value={text()}
              data-prompt-input=""
              onFocus={() => props.onFocus?.()}
              onPaste={onPaste}
              onInput={(e) => {
                setText(e.currentTarget.value);
                autoResize();
              }}
              placeholder={`Message ${agentShortName(props.session.agent)}…`}
              title="⌘/Ctrl+Enter to send"
              class="max-h-36 min-w-0 flex-1 resize-none rounded-xl border border-input bg-background px-3 py-2.5 text-[16px] leading-snug text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring pointer-fine:py-2 pointer-fine:text-xs"
            />

            <UiButton
              class="h-11 rounded-xl px-4 pointer-fine:h-9"
              disabled={sending() || attaching() || !hasDraft()}
              onClick={() => void send()}
            >
              {sending() ? "…" : turnActive() ? "Queue" : "Send"}
            </UiButton>
            <Show when={canStop()}>
              <button
                type="button"
                disabled={cancelling()}
                onClick={() => void cancelTurn()}
                class="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-destructive text-destructive-foreground hover:bg-red-600 active:bg-red-600 disabled:opacity-45 pointer-fine:h-9 pointer-fine:w-9"
                aria-label="Stop current turn"
                title="Stop current turn"
              >
                <Show when={!cancelling()} fallback={<span class="font-mono text-xs">…</span>}>
                  <span class="block h-3.5 w-3.5 rounded-[3px] bg-current" aria-hidden="true" />
                </Show>
              </button>
            </Show>
          </div>
          {props.statusLine}
        </div>
      </div>
    </>
  );
}
