import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { useNavigation } from "../../app/navigation";
import { useToasts } from "../../app/toasts";
import { HostPicker } from "../../components/HostSection";
import { Overlay } from "../../components/Overlay";
import { LeashLoader } from "../../components/LeashLoader";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { INPUT_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { CreateRoomBody } from "../../daemon/endpoints";
import type { BotProfile, RoomSummary } from "../../daemon/generated/protocol";
import { LOCAL_HOST_ID, normalizeHostId } from "../../daemon/hosts";
import { upsertRoom } from "../../daemon/state";
import { agentShortName, folderName } from "../../lib/format";
import { botColorStyle } from "../../lib/mentions";
import { useOpenBotsManager } from "../bots/controller";
import { ROOM_HOP_CHOICES } from "./RoomInfo";

/** Creates a room, puts it in the store before the daemon's event arrives, and opens it unless told not to navigate. */
export function useCreateRoom() {
  const daemon = useDaemon();
  const nav = useNavigation();
  return async (
    body: CreateRoomBody,
    options: { navigate?: boolean; hostId?: string } = {},
  ): Promise<RoomSummary> => {
    const hid = options.hostId;
    const room = await daemon.apiFor(hid).createRoom(body);
    daemon.update((d) => {
      upsertRoom(d, room);
      d.roomDetails[room.id] ??= { room, messages: [], approvals: [], elicitations: [], artifacts: [] };
    }, hid);
    if (options.navigate !== false) {
      nav.select({ kind: "room", id: room.id, hostId: hid }, { replace: nav.selection() !== null });
    }
    return room;
  };
}

export function BotPicker(props: { bots: BotProfile[]; selected: string[]; onChange: (ids: string[]) => void }) {
  return (
    <div class="scroll-touch max-h-48 space-y-1.5 overflow-y-auto">
      <For each={props.bots} keyed={(b) => b.id}>
        {(bot) => {
          const on = () => props.selected.includes(bot().id);
          const style = () => botColorStyle(bot().color);
          return (
            <button
              type="button"
              data-pick-bot={bot().id}
              aria-pressed={on() ? "true" : "false"}
              onClick={() => props.onChange(on() ? props.selected.filter((id) => id !== bot().id) : [...props.selected, bot().id])}
              class={[
                "flex w-full cursor-pointer touch-manipulation items-center justify-between gap-2.5 rounded-xl border px-3 py-2 text-left transition-colors",
                on() ? "border-action/55 bg-action/10" : "border-border bg-background hover:bg-muted",
              ].join(" ")}
            >
              <div class="flex min-w-0 items-center gap-2">
                <span class={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border text-sm ${style().badge}`}>{bot().avatar}</span>
                <div class="min-w-0">
                  <div class="flex items-center gap-1.5 text-xs">
                    <span class="truncate font-semibold text-foreground">{bot().name}</span>
                    <span class={`font-mono ${style().text}`}>@{bot().slug}</span>
                  </div>
                  <div class="truncate text-[11px] text-muted-foreground">{bot().role || agentShortName(bot().agent)}</div>
                </div>
              </div>
              <PhosphorIcon name={on() ? "check" : "plus"} class="h-4 w-4 shrink-0 text-action" />
            </button>
          );
        }}
      </For>
    </div>
  );
}

/** A new room: folder, bots, hop limit and an optional isolated worktree. */
export function CreateRoomOverlay(props: { open: boolean; onOpenChange: (open: boolean) => void; cwd?: string; hostId?: string }) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const createRoom = useCreateRoom();
  const openBotsManager = useOpenBotsManager();
  const [hostId, setHostId] = createSignal<string>(LOCAL_HOST_ID);
  const s = () => daemon.stateFor(hostId());
  const [title, setTitle] = createSignal("");
  const [cwd, setCwd] = createSignal("");
  const [botIds, setBotIds] = createSignal<string[]>([]);
  const [hops, setHops] = createSignal(6);
  const [isolate, setIsolate] = createSignal(false);
  const [branch, setBranch] = createSignal("");
  const [submitting, setSubmitting] = createSignal(false);

  const quickCwds = createMemo(() => {
    const seen = new Set<string>();
    for (const repo of s().repoView?.repos ?? []) {
      seen.add(repo.path);
      for (const wt of repo.worktrees) if (!wt.main) seen.add(wt.path);
    }
    return [...seen];
  });

  createEffect(
    () => props.open,
    (open) => {
      if (!open) return;
      const targetHost = normalizeHostId(props.hostId);
      setHostId(targetHost);
      setCwd(props.cwd ?? quickCwds()[0] ?? "~");
      setTitle("");
      setBotIds([]);
      setIsolate(false);
      setBranch("");
    },
  );

  function changeHost(next: string) {
    const hid = normalizeHostId(next);
    if (hid === hostId()) return;
    setHostId(hid);
    setBotIds([]);
    setCwd(quickCwds()[0] ?? "~");
  }

  async function submit() {
    const dir = cwd().trim();
    if (!dir) {
      toasts.error("Working directory is required");
      return;
    }
    setSubmitting(true);
    try {
      await createRoom(
        {
          title: title().trim() || null,
          cwd: dir,
          bot_ids: botIds(),
          concurrency_mode: "serial",
          max_bot_hops: hops(),
          isolate_worktree: isolate() || undefined,
          worktree_branch: isolate() && branch().trim() ? branch().trim() : null,
        },
        { hostId: hostId() },
      );
      props.onOpenChange(false);
    } catch (err) {
      toasts.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Overlay
      open={props.open}
      onOpenChange={props.onOpenChange}
      title="New bot room"
      description="Several bots in one folder, handing work to each other by @mention."
      size="lg"
      tall
      footer={
        <UiButton size="lg" class="w-full lg:w-auto" disabled={submitting()} onClick={() => void submit()}>
          {submitting() ? (
            <>
              <LeashLoader class="h-5 w-5" />
              Creating…
            </>
          ) : (
            "Create room"
          )}
        </UiButton>
      }
    >
      <div data-create-room="" class="space-y-4 pb-3">
        <HostPicker value={hostId()} onChange={changeHost} />
        <div class="space-y-2">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-medium text-muted-foreground">Bots ({botIds().length} selected)</span>
            <UiButton variant="secondary" size="sm" onClick={() => openBotsManager(hostId())}>
              + Manage bots
            </UiButton>
          </div>
          <Show
            when={s().bots.length > 0}
            fallback={
              <div class="rounded-xl border border-border bg-background p-3.5 text-center text-xs text-muted-foreground">
                No bots yet. Create personas first, or create an empty room and add bots later.
              </div>
            }
          >
            <BotPicker bots={s().bots} selected={botIds()} onChange={setBotIds} />
          </Show>
        </div>

        <div>
          <span class="mb-1.5 block text-xs font-medium text-muted-foreground">Max bot-to-bot hops</span>
          <div class="flex items-center gap-1">
            <For each={ROOM_HOP_CHOICES}>
              {(n) => (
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
              )}
            </For>
          </div>
        </div>

        <div>
          <label class="mb-1.5 block text-xs font-medium text-muted-foreground" for="create-room-cwd">
            Working directory
          </label>
          <Show when={quickCwds().length > 0}>
            <div class="no-scrollbar mb-2 flex gap-1.5 overflow-x-auto pb-0.5">
              <For each={quickCwds()}>
                {(path) => (
                  <button
                    type="button"
                    title={path}
                    onClick={() => setCwd(path)}
                    class={[
                      "shrink-0 cursor-pointer rounded-full border px-3 py-1 font-mono text-xs transition-colors",
                      cwd() === path ? "border-primary bg-accent text-foreground" : "border-border bg-background text-muted-foreground",
                    ].join(" ")}
                  >
                    {folderName(path)}
                  </button>
                )}
              </For>
            </div>
          </Show>
          <input
            id="create-room-cwd"
            type="text"
            value={cwd()}
            onInput={(e) => setCwd(e.currentTarget.value)}
            placeholder="/path/to/repo"
            autocapitalize="off"
            autocorrect="off"
            spellcheck={false}
            class={`${INPUT_CLS} font-mono`}
          />
        </div>

        <div class="space-y-2.5 rounded-xl border border-border bg-background/70 p-3">
          <label class="flex cursor-pointer items-center justify-between gap-3">
            <div class="min-w-0">
              <div class="text-sm font-medium text-foreground pointer-fine:text-xs">Isolate git worktree</div>
              <div class="text-[11px] text-muted-foreground">A dedicated branch and checkout for the room</div>
            </div>
            <input
              type="checkbox"
              checked={isolate()}
              onChange={(e) => setIsolate(e.currentTarget.checked)}
              class="h-5 w-5 shrink-0 rounded border-input accent-action"
            />
          </label>
          <Show when={isolate()}>
            <input
              type="text"
              value={branch()}
              onInput={(e) => setBranch(e.currentTarget.value)}
              placeholder="branch name (optional)"
              autocapitalize="off"
              spellcheck={false}
              class={`${INPUT_CLS} font-mono`}
            />
          </Show>
        </div>

        <div>
          <label class="mb-1.5 block text-xs font-medium text-muted-foreground" for="create-room-title">
            Title (optional)
          </label>
          <input
            id="create-room-title"
            type="text"
            value={title()}
            onInput={(e) => setTitle(e.currentTarget.value)}
            placeholder="e.g. Auth refactor room"
            class={INPUT_CLS}
          />
        </div>
      </div>
    </Overlay>
  );
}
