import { For, Show, createSignal } from "solid-js";
import { PromptFileChips } from "../../components/PromptFileChips";
import { LeashLoader } from "../../components/LeashLoader";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import type { LiveRoomBotStream } from "../../daemon/state";
import type { RoomMemberSummary, RoomMessage } from "../../daemon/generated/protocol";
import { formatTimeShort } from "../../lib/format";
import { promptImageDataUrl } from "../../lib/image";
import { botColorStyle } from "../../lib/mentions";
import { MarkdownText } from "../chat/MarkdownText";

// The outer swipe-back owns the left edge; a reply swipe starting there would fight it.
const EDGE_PX = 28;
const REPLY_AT_PX = 44;

export function senderLabel(msg: Pick<RoomMessage, "sender_handle" | "sender_name">): string {
  return msg.sender_handle ? `@${msg.sender_handle}` : msg.sender_name || "You";
}

/** One room message. Touch screens reply with a swipe to the right; every screen has the reply button. */
export function RoomMessageBubble(props: {
  message: RoomMessage;
  member: RoomMemberSummary | null;
  members: RoomMemberSummary[];
  replyTarget: RoomMessage | null;
  multiBot: boolean;
  onReply?: (msg: RoomMessage) => void;
  onJumpTo: (msgId: string) => void;
  onOpenImage: (url: string) => void;
}) {
  const [dragX, setDragXSignal] = createSignal(0);
  // A signal read sees its write only after the next flush; touchend needs the latest offset.
  let offset = 0;
  const setDragX = (x: number) => {
    offset = x;
    setDragXSignal(x);
  };
  let startX = 0;
  let startY = 0;
  let tracking = false;
  let horizontal = false;

  const human = () => props.message.sender_kind === "human";
  const style = () => botColorStyle(props.member?.color);
  const mentionHandles = () => props.members.map((member) => member.handle);
  const mentionClass = (handle: string) => {
    const member = props.members.find((m) => m.handle.toLowerCase() === handle.toLowerCase());
    if (!member) return undefined;
    return [botColorStyle(member.color).chip, "rounded px-1 py-0.5 font-medium"].join(" ");
  };

  function onTouchStart(e: TouchEvent) {
    if (!props.onReply || e.touches.length !== 1) return;
    const t = e.touches[0]!;
    if (t.clientX <= EDGE_PX) return;
    startX = t.clientX;
    startY = t.clientY;
    tracking = true;
    horizontal = false;
  }

  function onTouchMove(e: TouchEvent) {
    if (!tracking || e.touches.length !== 1) return;
    const t = e.touches[0]!;
    const dx = t.clientX - startX;
    const dy = Math.abs(t.clientY - startY);
    if (!horizontal) {
      if (dy > 14 && dy > Math.abs(dx)) {
        tracking = false;
        setDragX(0);
        return;
      }
      if (dx > 12 && dx > dy * 1.4) horizontal = true;
    }
    if (horizontal && dx > 0) setDragX(Math.min(68, dx * 0.72));
  }

  function onTouchEnd() {
    if (!tracking) return;
    const final = offset;
    tracking = false;
    horizontal = false;
    setDragX(0);
    if (final >= REPLY_AT_PX) props.onReply?.(props.message);
  }

  return (
    <Show
      when={props.message.sender_kind !== "system"}
      fallback={
        <div id={`room-msg-${props.message.id}`} data-room-message={props.message.id} data-sender="system" class="flex justify-center py-0.5">
          <div class="rounded-full border border-border/70 bg-card/80 px-3 py-1 text-center text-[11px] text-muted-foreground">
            {props.message.text}
          </div>
        </div>
      }
    >
      <div
        id={`room-msg-${props.message.id}`}
        data-room-message={props.message.id}
        data-sender={props.message.sender_kind}
        data-swipe-ignore="true"
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
        class={`relative flex ${human() ? "justify-end" : "justify-start"}`}
      >
        <Show when={dragX() > 8}>
          <div
            class="pointer-events-none absolute left-1 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full border border-status-running/40 bg-status-running/15 text-xs text-status-running"
            style={{ opacity: Math.min(1, dragX() / REPLY_AT_PX) }}
          >
            <PhosphorIcon name="arrow-u-up-left" class="h-3.5 w-3.5" />
          </div>
        </Show>
        <div
          style={{
            transform: dragX() > 0 ? `translateX(${dragX()}px)` : undefined,
            transition: dragX() === 0 ? "transform 160ms ease-out" : "none",
          }}
          class={[
            "max-w-[90%] space-y-1.5 rounded-2xl border px-3.5 py-2.5 shadow-xs lg:max-w-[75%]",
            human()
              ? "rounded-br-sm border-border bg-accent text-foreground"
              : `rounded-bl-sm bg-card/90 text-foreground ${style().border}`,
          ].join(" ")}
        >
          <div class="flex items-center justify-between gap-2 text-[11px]">
            <Show
              when={!human()}
              fallback={
                <div class="flex min-w-0 items-center gap-1.5">
                  <span class="font-semibold text-foreground">You</span>
                  <Show when={props.multiBot && props.message.mentions.length === 0}>
                    <span class="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground" title="Untagged: no bot was woken">
                      note
                    </span>
                  </Show>
                </div>
              }
            >
              <div class="flex min-w-0 items-center gap-1.5">
                <span class="shrink-0 text-sm leading-none">{props.member?.avatar ?? "🤖"}</span>
                <span class="truncate font-semibold text-foreground">
                  {props.message.sender_name || props.member?.name || props.message.sender_handle}
                </span>
                <Show when={props.message.sender_handle}>
                  {(h) => <span class={`shrink-0 font-mono font-semibold ${style().text}`}>@{h()}</span>}
                </Show>
                <Show when={props.member?.model}>
                  {(m) => <span class="hidden truncate text-[10px] text-muted-foreground sm:inline">· {m()}</span>}
                </Show>
              </div>
            </Show>
            <div class="flex shrink-0 items-center gap-1.5">
              <span class="text-[10px] text-muted-foreground">{formatTimeShort(props.message.ts_ms)}</span>
              <Show when={props.onReply}>
                {(reply) => (
                  <button
                    type="button"
                    onClick={() => reply()(props.message)}
                    data-reply-to={props.message.id}
                    aria-label="Reply to message"
                    title="Reply and tag the sender"
                    class="flex h-6 w-6 cursor-pointer touch-manipulation items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground active:bg-accent"
                  >
                    <PhosphorIcon name="arrow-u-up-left" class="h-3.5 w-3.5" />
                  </button>
                )}
              </Show>
            </div>
          </div>

          <Show when={props.replyTarget}>
            {(orig) => (
              <button
                type="button"
                onClick={() => props.onJumpTo(orig().id)}
                class="block w-full cursor-pointer rounded-lg border-l-2 border-action/70 bg-background/70 px-2.5 py-1 text-left text-[11px] text-muted-foreground hover:bg-accent/50 active:bg-accent/50"
              >
                <span class="font-mono font-semibold text-foreground/90">{senderLabel(orig())}</span>
                <span class="ml-1.5 line-clamp-1">{orig().text}</span>
              </button>
            )}
          </Show>

          <Show when={(props.message.images?.length ?? 0) > 0}>
            <div class="flex flex-wrap gap-1.5 pt-0.5">
              <For each={props.message.images ?? []}>
                {(img) => (
                  <button
                    type="button"
                    onClick={() => props.onOpenImage(promptImageDataUrl(img))}
                    class="block h-24 w-24 cursor-pointer overflow-hidden rounded-lg border border-border bg-background"
                  >
                    <img src={promptImageDataUrl(img)} alt={img.name ?? "Attached image"} class="h-full w-full object-cover" />
                  </button>
                )}
              </For>
            </div>
          </Show>

          <Show when={(props.message.files?.length ?? 0) > 0}>
            <PromptFileChips files={props.message.files ?? []} class="pt-0.5" />
          </Show>

          <Show when={props.message.text.trim().length > 0}>
            <div class="break-words text-sm leading-relaxed">
              <MarkdownText
                text={props.message.text}
                mentionHandles={mentionHandles()}
                mentionClass={mentionClass}
              />
            </div>
          </Show>
        </div>
      </div>
    </Show>
  );
}

/** The active bot's reply while it streams, before it lands as a message. */
export function LiveStreamBubble(props: {
  stream: LiveRoomBotStream;
  member: RoomMemberSummary | null;
  members: RoomMemberSummary[];
}) {
  const style = () => botColorStyle(props.member?.color);
  const mentionHandles = () => props.members.map((member) => member.handle);
  const mentionClass = (handle: string) => {
    const member = props.members.find((m) => m.handle.toLowerCase() === handle.toLowerCase());
    if (!member) return undefined;
    return [botColorStyle(member.color).chip, "rounded px-1 py-0.5 font-medium"].join(" ");
  };
  return (
    <div class="flex justify-start" data-room-live-stream={props.stream.handle}>
      <div class={`max-w-[90%] space-y-1.5 rounded-2xl rounded-bl-sm border bg-card/90 px-3.5 py-2.5 lg:max-w-[75%] ${style().border}`}>
        <div class="flex items-center gap-1.5 text-[11px]">
          <LeashLoader class="h-5 w-5" />
          <span>{props.member?.avatar ?? "🤖"}</span>
          <span class="font-semibold text-foreground">{props.member?.name ?? props.stream.handle}</span>
          <span class={`font-mono font-semibold ${style().text}`}>@{props.stream.handle}</span>
          <span class="text-foreground/75">working…</span>
        </div>
        <Show when={props.stream.latestToolTitle}>
          {(tool) => (
            <div class="truncate rounded-lg border border-border/70 bg-background/80 px-2.5 py-1 font-mono text-[11px] text-action">
              <PhosphorIcon name="wrench" class="mr-1 inline h-3 w-3" /> {tool()}
            </div>
          )}
        </Show>
        <Show when={props.stream.text.trim().length > 0}>
          <div class="break-words text-sm leading-relaxed">
            <MarkdownText
              text={props.stream.text}
              mentionHandles={mentionHandles()}
              mentionClass={mentionClass}
            />
          </div>
        </Show>
      </div>
    </div>
  );
}
