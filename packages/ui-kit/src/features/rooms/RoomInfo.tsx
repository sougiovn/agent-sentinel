import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { useToasts } from "../../app/toasts";
import { CopyButton } from "../../components/links";
import { Overlay } from "../../components/Overlay";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { INPUT_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { RoomMemberSummary, RoomSummary, SessionUsage, UpdateRoomRequest } from "../../daemon/generated/protocol";
import { upsertRoom } from "../../daemon/state";
import { modeOption } from "../../lib/agent-modes";
import { agentShortName, folderName } from "../../lib/format";
import { AgentModeChoices, ContextUsageStats } from "../chat/SessionInfo";
import { botColorStyle } from "../../lib/mentions";
import { useOpenBotsManager } from "../bots/controller";

export const ROOM_HOP_CHOICES = [3, 6, 10, 15];

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function roomTitle(room: Pick<RoomSummary, "title" | "cwd">): string {
  return room.title || folderName(room.cwd);
}

/** Sums the room members' reported usage into one room-level context/token summary. */
export function aggregateRoomUsage(room: Pick<RoomSummary, "members">): SessionUsage | null {
  const usages = room.members
    .map((member) => member.usage)
    .filter((usage): usage is SessionUsage => usage != null);
  if (usages.length === 0) return null;
  const total = (pick: (usage: SessionUsage) => number | null | undefined): number | undefined => {
    const values = usages.map(pick).filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) : undefined;
  };
  const withCost = usages.filter((usage) => usage.cost_amount != null);
  const currency = withCost[0]?.cost_currency ?? null;
  const sameCurrency = withCost.every((usage) => (usage.cost_currency ?? null) === currency);
  return {
    context_used: total((usage) => usage.context_used),
    context_size: total((usage) => usage.context_size),
    cost_amount: withCost.length > 0 && sameCurrency ? total((usage) => usage.cost_amount) : undefined,
    cost_currency: withCost.length > 0 && sameCurrency ? currency : undefined,
    input_tokens: total((usage) => usage.input_tokens),
    output_tokens: total((usage) => usage.output_tokens),
    total_tokens: total((usage) => usage.total_tokens),
    thought_tokens: total((usage) => usage.thought_tokens),
    cached_read_tokens: total((usage) => usage.cached_read_tokens),
    cached_write_tokens: total((usage) => usage.cached_write_tokens),
  };
}

/** Room PATCH that keeps the store in step with the answer. */
export function useRoomActions(room: () => RoomSummary, hostId?: () => string | null | undefined) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [busy, setBusy] = createSignal(false);
  const hid = () => hostId?.() ?? undefined;
  async function run(call: () => Promise<RoomSummary>): Promise<boolean> {
    setBusy(true);
    try {
      const updated = await call();
      daemon.update((d) => upsertRoom(d, updated), hid());
      return true;
    } catch (err) {
      toasts.error(message(err));
      return false;
    } finally {
      setBusy(false);
    }
  }
  return {
    busy,
    update: (body: UpdateRoomRequest) => run(() => daemon.apiFor(hid()).updateRoom(room().id, body)),
    stop: () => run(() => daemon.apiFor(hid()).stopRoom(room().id)),
    continueHandoff: () => run(() => daemon.apiFor(hid()).continueRoomHandoff(room().id)),
    addMember: (botId: string) => run(() => daemon.apiFor(hid()).addRoomMember(room().id, { bot_id: botId })),
    removeMember: (handle: string) => run(() => daemon.apiFor(hid()).removeRoomMember(room().id, handle)),
  };
}

function MemberCard(props: {
  room: RoomSummary;
  hostId?: string;
  member: RoomMemberSummary;
  onRemove: () => void;
  removing: boolean;
  readOnly?: boolean;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [busy, setBusy] = createSignal(false);
  const [pickerOpen, setPickerOpen] = createSignal(false);
  const style = () => botColorStyle(props.member.color);
  const option = (key: string) =>
    (props.member.config_options ?? []).find((o) => o.category?.toLowerCase() === key || o.id.toLowerCase() === key) ?? null;
  const modelOpt = createMemo(() => option("model"));
  const thoughtOpt = createMemo(() => option("thought_level"));
  const modelName = () => {
    const opt = modelOpt();
    if (opt) return opt.options.find((c) => c.value === opt.current_value)?.name || opt.current_value;
    return props.member.model ?? "Default (agent-managed)";
  };

  async function call(run: () => Promise<unknown>) {
    setBusy(true);
    try {
      await run();
      await daemon.loadRoom(props.room.id, props.hostId);
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-room-member={props.member.handle} class="space-y-2.5 rounded-xl border border-border bg-background p-3">
      <div class="flex items-start justify-between gap-2">
        <div class="flex min-w-0 items-center gap-2">
          <span class={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border text-base ${style().badge}`}>
            {props.member.avatar}
          </span>
          <div class="min-w-0">
            <div class="flex min-w-0 items-center gap-1.5">
              <span class="truncate text-sm font-semibold text-foreground">{props.member.name}</span>
              <span class={`shrink-0 font-mono text-xs font-semibold ${style().text}`}>@{props.member.handle}</span>
            </div>
            <div class="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <span class="font-mono">{agentShortName(props.member.agent)}</span>
              <span>·</span>
              <span>{props.room.active_handle === props.member.handle ? "running" : props.member.status}</span>
              <span>·</span>
              <span class="font-mono">seen #{props.member.last_seen_seq}</span>
              <Show when={props.member.pending_approvals > 0}>
                <span class="text-status-waiting">· {props.member.pending_approvals} approval(s)</span>
              </Show>
            </div>
          </div>
        </div>
        <Show when={!props.readOnly}>
          <UiButton variant="ghost" size="sm" disabled={busy() || props.removing} title="Remove bot from room" onClick={() => props.onRemove()}>
            Remove
          </UiButton>
        </Show>
      </div>
      <Show when={props.member.role}>
        <div class="text-xs text-muted-foreground">{props.member.role}</div>
      </Show>

      <div class="space-y-2 rounded-lg border border-border/70 bg-card/60 p-2.5">
        <div class="flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="text-[10px] uppercase tracking-wide text-muted-foreground">Model</div>
            <div class="truncate text-xs font-semibold text-foreground">{modelName()}</div>
          </div>
          <Show when={!props.readOnly && (modelOpt()?.options.length ?? 0) > 1}>
            <UiButton variant="secondary" size="sm" disabled={busy()} onClick={() => setPickerOpen((v) => !v)}>
              {pickerOpen() ? "Done" : "Change"}
            </UiButton>
          </Show>
        </div>
        <Show when={pickerOpen() ? modelOpt() : null}>
          {(opt) => (
            <div class="max-h-44 space-y-1 overflow-y-auto border-t border-border/60 pt-2">
              <For each={opt().options} keyed={(c) => c.value}>
                {(choice) => {
                  const selected = () => opt().current_value === choice().value;
                  return (
                    <button
                      type="button"
                      disabled={busy()}
                      onClick={() =>
                        selected()
                          ? setPickerOpen(false)
                          : void call(async () => {
                              await daemon.apiFor(props.hostId).setSessionConfigOption(props.member.session_id, { config_id: opt().id, value: choice().value });
                              setPickerOpen(false);
                            })
                      }
                      class={[
                        "flex w-full cursor-pointer touch-manipulation items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs",
                        selected() ? "border-action/50 bg-action/10 text-foreground" : "border-border/60 bg-background text-muted-foreground hover:bg-muted",
                      ].join(" ")}
                    >
                      <span class="truncate font-medium">{choice().name}</span>
                      <Show when={selected()}>
                        <PhosphorIcon name="check" class="h-4 w-4 text-status-running" />
                      </Show>
                    </button>
                  );
                }}
              </For>
            </div>
          )}
        </Show>
        <Show when={!props.readOnly && (thoughtOpt()?.options.length ?? 0) > 0 ? thoughtOpt() : null}>
          {(opt) => (
            <div class="flex flex-wrap gap-1 border-t border-border/60 pt-2">
              <For each={opt().options} keyed={(c) => c.value}>
                {(choice) => (
                  <button
                    type="button"
                    disabled={busy()}
                    aria-pressed={opt().current_value === choice().value ? "true" : "false"}
                    onClick={() => {
                      if (opt().current_value === choice().value) return;
                      void call(() =>
                        daemon.apiFor(props.hostId).setSessionConfigOption(props.member.session_id, { config_id: opt().id, value: choice().value }),
                      );
                    }}
                    class={[
                      "min-w-[54px] flex-1 cursor-pointer touch-manipulation rounded-md border px-2 py-1 text-[11px] font-semibold",
                      opt().current_value === choice().value ? "border-primary bg-accent text-foreground" : "border-border/60 bg-background text-muted-foreground",
                    ].join(" ")}
                  >
                    {choice().name}
                  </button>
                )}
              </For>
            </div>
          )}
        </Show>
      </div>

      <Show when={!props.readOnly}>
        <AgentModeChoices
          compact
          label={`Permission mode of @${props.member.handle}`}
          option={modeOption(props.member.config_options)}
          disabled={busy()}
          onPick={(value) => {
            const opt = modeOption(props.member.config_options);
            if (opt) void call(() => daemon.apiFor(props.hostId).setSessionConfigOption(props.member.session_id, { config_id: opt.id, value }));
          }}
        />
      </Show>
    </div>
  );
}

/** The room's title, members (with per-bot model and permission mode), hop limit and folder. */
export function RoomInfoOverlay(props: {
  room: RoomSummary;
  hostId?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Opens with the add-bot picker shown. */
  addOpen?: boolean;
}) {
  const daemon = useDaemon();
  const openBotsManager = useOpenBotsManager();
  const actions = useRoomActions(() => props.room, () => props.hostId);
  const [adding, setAdding] = createSignal(false);
  const [titleDraft, setTitleDraft] = createSignal<string | null>(null);
  const archived = () => props.room.archived_at != null;
  const showAdd = () => !archived() && adding();
  createEffect(
    () => props.open && Boolean(props.addOpen),
    (open) => void (open && setAdding(true)),
  );
  const addable = createMemo(() => {
    const inRoom = new Set(props.room.members.map((m) => m.bot_id));
    return daemon.stateFor(props.hostId).bots.filter((b) => !inRoom.has(b.id));
  });

  async function saveTitle() {
    const next = titleDraft()?.trim();
    if (next === undefined) return;
    if (await actions.update({ title: next || null })) setTitleDraft(null);
  }

  return (
    <Overlay
      open={props.open}
      onOpenChange={(open) => {
        if (!open) {
          setAdding(false);
          setTitleDraft(null);
        }
        props.onOpenChange(open);
      }}
      title={roomTitle(props.room)}
      description={
        archived()
          ? `${props.room.members.length} bot(s) · archived (read-only)`
          : `${props.room.members.length} bot(s) · serial turns · max ${props.room.max_bot_hops} hops`
      }
      size="lg"
      tall
    >
      <div data-room-info={props.room.id} class="space-y-4 pb-3">
        <Show when={!archived()}>
          <div class="space-y-1.5">
            <label class="block text-xs font-medium text-muted-foreground" for={`room-title-${props.room.id}`}>
              Title
            </label>
            <div class="flex gap-2">
              <input
                id={`room-title-${props.room.id}`}
                type="text"
                value={titleDraft() ?? props.room.title}
                onInput={(e) => setTitleDraft(e.currentTarget.value)}
                placeholder={folderName(props.room.cwd)}
                class={INPUT_CLS}
              />
              <Show when={titleDraft() !== null && titleDraft() !== props.room.title}>
                <UiButton size="md" disabled={actions.busy()} onClick={() => void saveTitle()}>
                  Rename
                </UiButton>
              </Show>
            </div>
          </div>
        </Show>

        <div class="flex items-center justify-between gap-2">
          <div class="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Bots in room</div>
          <Show when={!archived()}>
            <UiButton variant="secondary" size="sm" onClick={() => setAdding((v) => !v)}>
              {showAdd() ? "Hide" : "+ Add bot"}
            </UiButton>
          </Show>
        </div>

        <Show when={showAdd()}>
          <div data-room-add-bot="" class="space-y-2 rounded-xl border border-action/40 bg-background p-3">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-semibold text-foreground">Add a bot to the room</span>
              <button
                type="button"
                onClick={() => {
                  props.onOpenChange(false);
                  openBotsManager();
                }}
                class="cursor-pointer text-[11px] font-semibold text-action hover:text-action-hover"
              >
                + Create new bot
              </button>
            </div>
            <Show
              when={addable().length > 0}
              fallback={<div class="text-xs text-muted-foreground">Every bot is already in this room. Create another persona to add more.</div>}
            >
              <div class="space-y-1.5">
                <For each={addable()} keyed={(b) => b.id}>
                  {(bot) => (
                    <button
                      type="button"
                      data-add-bot={bot().id}
                      disabled={actions.busy()}
                      onClick={() => void actions.addMember(bot().id)}
                      class="flex w-full cursor-pointer touch-manipulation items-center justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-2 text-left hover:bg-accent active:bg-accent"
                    >
                      <div class="flex min-w-0 items-center gap-2">
                        <span>{bot().avatar}</span>
                        <div class="min-w-0">
                          <div class="truncate text-xs font-semibold text-foreground">
                            {bot().name} <span class={`font-mono ${botColorStyle(bot().color).text}`}>@{bot().slug}</span>
                          </div>
                          <div class="truncate text-[11px] text-muted-foreground">{bot().role || agentShortName(bot().agent)}</div>
                        </div>
                      </div>
                      <span class="text-xs font-bold text-status-running">+ Add</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </Show>

        <div class="grid gap-2.5 lg:grid-cols-2">
          <For each={props.room.members} keyed={(m) => m.handle}>
            {(member) => (
              <MemberCard
                room={props.room}
                hostId={props.hostId}
                member={member()}
                removing={actions.busy()}
                readOnly={archived()}
                onRemove={() => void actions.removeMember(member().handle)}
              />
            )}
          </For>
        </div>

        <Show when={!archived()}>
          <div>
            <div class="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Max bot-to-bot hops</div>
            <HopPicker room={props.room} busy={actions.busy()} onPick={(n) => void actions.update({ max_bot_hops: n })} />
          </div>
        </Show>

        <div class="space-y-1.5 rounded-xl border border-border bg-background p-3 text-xs">
          <div class="flex items-center justify-between gap-2">
            <span class="text-muted-foreground">Working directory</span>
            <CopyButton text={props.room.cwd} size="sm" variant="secondary" />
          </div>
          <div class="break-all rounded-lg border border-border/60 bg-card/60 px-2.5 py-1.5 font-mono text-[11px] text-foreground">{props.room.cwd}</div>
          <Show when={props.room.worktree_branch}>
            {(branch) => (
              <div class="flex items-center gap-1 font-mono text-[11px] text-action">
                <PhosphorIcon name="git-branch" class="h-3.5 w-3.5" /> {branch()}
              </div>
            )}
          </Show>
        </div>
      </div>
    </Overlay>
  );
}

/** Popover content opened from the topbar context ring: room total plus each bot's token stats. */
export function RoomContextUsageContent(props: { room: RoomSummary }) {
  const roomUsage = () => aggregateRoomUsage(props.room);
  return (
    <div data-room-context-usage-overlay="" class="space-y-4">
      <div class="space-y-1.5">
        <div class="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Room total</div>
        <Show
          when={roomUsage()}
          fallback={
            <div class="rounded-xl border border-dashed border-border p-3 text-xs text-muted-foreground">
              Waiting for agent context metrics
            </div>
          }
        >
          {(usage) => <ContextUsageStats usage={usage()} />}
        </Show>
      </div>
      <div class="space-y-2">
        <div class="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Bots</div>
        <For each={props.room.members} keyed={(member) => member.handle}>
          {(member) => (
            <div data-room-context-member={member().handle} class="space-y-1.5">
              <div class="flex min-w-0 items-center gap-1.5 text-xs">
                <span>{member().avatar}</span>
                <span class="truncate font-semibold text-foreground">{member().name}</span>
                <span class="shrink-0 font-mono text-muted-foreground">@{member().handle}</span>
              </div>
              <Show
                when={member().usage}
                fallback={
                  <div class="rounded-xl border border-dashed border-border p-3 text-xs text-muted-foreground">
                    No usage reported yet
                  </div>
                }
              >
                {(usage) => <ContextUsageStats usage={usage()} />}
              </Show>
            </div>
          )}
        </For>
      </div>
    </div>
  );
}

export function HopPicker(props: { room: RoomSummary; busy: boolean; onPick: (hops: number) => void }) {
  return (
    <div role="group" aria-label="Max bot hops" class="grid grid-cols-4 gap-1.5">
      <For each={ROOM_HOP_CHOICES}>
        {(n) => (
          <button
            type="button"
            data-hops={n}
            disabled={props.busy}
            aria-pressed={props.room.max_bot_hops === n ? "true" : "false"}
            onClick={() => props.onPick(n)}
            class={[
              "cursor-pointer touch-manipulation rounded-xl border py-2 font-mono text-xs font-semibold",
              props.room.max_bot_hops === n ? "border-primary bg-accent text-foreground" : "border-border bg-background text-muted-foreground hover:bg-muted",
            ].join(" ")}
          >
            {n}
          </button>
        )}
      </For>
    </div>
  );
}
