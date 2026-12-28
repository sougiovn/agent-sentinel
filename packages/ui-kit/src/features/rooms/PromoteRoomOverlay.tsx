import { Show, createEffect, createSignal } from "solid-js";
import { useNavigation } from "../../app/navigation";
import { useToasts } from "../../app/toasts";
import { Overlay } from "../../components/Overlay";
import { LeashLoader } from "../../components/LeashLoader";
import { INPUT_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { SessionSummary } from "../../daemon/generated/protocol";
import { upsertRoom } from "../../daemon/state";
import { agentShortName, folderName } from "../../lib/format";
import { useOpenBotsManager } from "../bots/controller";
import { BotPicker } from "./CreateRoomOverlay";
import { ROOM_HOP_CHOICES } from "./RoomInfo";

/**
 * Turns a session into a room: its history becomes the room's, it joins as the first member, and
 * the chosen bots join next to it. The room opens in place of the session.
 */
export function PromoteRoomOverlay(props: { session: SessionSummary | null; hostId?: string; onClose: () => void }) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const nav = useNavigation();
  const openBotsManager = useOpenBotsManager();
  const hostId = () => props.hostId ?? "local";
  const hostBots = () => daemon.stateFor(hostId()).bots;
  const [title, setTitle] = createSignal("");
  const [handle, setHandle] = createSignal("");
  const [botIds, setBotIds] = createSignal<string[]>([]);
  const [hops, setHops] = createSignal(6);
  const [submitting, setSubmitting] = createSignal(false);

  createEffect(
    () => props.session?.id,
    () => {
      setTitle("");
      setHandle("");
      setBotIds([]);
    },
  );

  async function submit() {
    const session = props.session;
    if (!session) return;
    setSubmitting(true);
    try {
      const room = await daemon.apiFor(hostId()).promoteSessionToRoom(session.id, {
        title: title().trim() || null,
        existing_bot_handle: handle().trim() || null,
        additional_bot_ids: botIds(),
        max_bot_hops: hops(),
      });
      daemon.update((d) => upsertRoom(d, room), hostId());
      props.onClose();
      nav.select({ kind: "room", id: room.id, hostId: hostId() }, { replace: true });
    } catch (err) {
      toasts.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Overlay
      open={props.session !== null}
      onOpenChange={(open) => {
        if (!open && !submitting()) props.onClose();
      }}
      title="Convert to room"
      description="The session joins as the room's first bot, with its history."
      size="lg"
      tall
      footer={
        <UiButton size="lg" class="w-full lg:w-auto" disabled={submitting()} onClick={() => void submit()}>
          {submitting() ? (
            <>
              <LeashLoader class="h-5 w-5" />
              Converting…
            </>
          ) : (
            "Convert to room"
          )}
        </UiButton>
      }
    >
      <Show when={props.session}>
        {(session) => (
          <div data-promote-room={session().id} class="space-y-4 pb-3">
            <div class="rounded-xl border border-border bg-background p-3 text-xs">
              <div class="font-semibold text-foreground">{session().title || folderName(session().cwd)}</div>
              <div class="font-mono text-[11px] text-muted-foreground">
                {agentShortName(session().agent)} · {session().cwd}
              </div>
            </div>
            <div class="grid gap-3 sm:grid-cols-2">
              <label class="block">
                <span class="mb-1 block text-xs font-medium text-muted-foreground">Room title (optional)</span>
                <input
                  type="text"
                  value={title()}
                  onInput={(e) => setTitle(e.currentTarget.value)}
                  placeholder={`Room · ${folderName(session().cwd)}`}
                  class={INPUT_CLS}
                />
              </label>
              <label class="block">
                <span class="mb-1 block text-xs font-medium text-muted-foreground">This session's handle (optional)</span>
                <input
                  type="text"
                  value={handle()}
                  onInput={(e) => setHandle(e.currentTarget.value)}
                  placeholder={session().agent}
                  autocapitalize="off"
                  spellcheck={false}
                  class={`${INPUT_CLS} font-mono`}
                />
              </label>
            </div>
            <div class="space-y-2">
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-medium text-muted-foreground">Add bots ({botIds().length} selected)</span>
                <UiButton variant="secondary" size="sm" onClick={() => openBotsManager(hostId())}>
                  + Manage bots
                </UiButton>
              </div>
              <Show when={hostBots().length > 0} fallback={<div class="text-xs text-muted-foreground">No other bots yet.</div>}>
                <BotPicker bots={hostBots()} selected={botIds()} onChange={setBotIds} />
              </Show>
            </div>
            <div>
              <span class="mb-1.5 block text-xs font-medium text-muted-foreground">Max bot-to-bot hops</span>
              <div class="flex items-center gap-1">
                {ROOM_HOP_CHOICES.map((n) => (
                  <button
                    type="button"
                    aria-pressed={hops() === n ? "true" : "false"}
                    onClick={() => setHops(n)}
                    class={[
                      "cursor-pointer touch-manipulation rounded-lg border px-3 py-1 font-mono text-xs font-semibold",
                      hops() === n ? "border-primary bg-accent text-foreground" : "border-border bg-card text-muted-foreground",
                    ].join(" ")}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </Show>
    </Overlay>
  );
}
