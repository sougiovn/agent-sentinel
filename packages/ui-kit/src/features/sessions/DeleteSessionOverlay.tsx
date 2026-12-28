import { Show, createEffect, createSignal } from "solid-js";
import { selectionHostId, useNavigation } from "../../app/navigation";
import { useToasts } from "../../app/toasts";
import { Overlay } from "../../components/Overlay";
import { LeashLoader } from "../../components/LeashLoader";
import { UiButton } from "../../components/primitives";
import { isNotFound } from "../../daemon/client";
import { useDaemon } from "../../daemon/context";
import { normalizeHostId } from "../../daemon/hosts";
import type { RoomSummary, SessionSummary } from "../../daemon/generated/protocol";
import { removeRoom, removeSession } from "../../daemon/state";
import { clearComposerDraft, composerDraftKey } from "../../lib/composer-drafts";
import { agentShortName, folderName } from "../../lib/format";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Stops and deletes a session (optionally its worktree), and leaves it if it was open. */
export function useDeleteSession() {
  const daemon = useDaemon();
  const nav = useNavigation();
  return async (session: SessionSummary, opts: { cleanupWorktree?: boolean; hostId?: string } = {}) => {
    const hid = normalizeHostId(opts.hostId);
    const api = daemon.apiFor(hid);
    if (opts.cleanupWorktree && session.worktree_path) {
      try {
        await api.cleanupWorktree(session.id);
      } catch {
        // Best effort: a broken worktree must not block deleting the session.
      }
    }
    try {
      await api.stopSession(session.id);
    } catch (err) {
      // Already gone on the daemon, so no removal event will come.
      if (!isNotFound(err)) throw err;
    }
    daemon.update((d) => removeSession(d, session.id), hid);
    clearComposerDraft(composerDraftKey({ id: hid }, "session", session.id));
    const sel = nav.selection();
    if (sel?.kind === "session" && sel.id === session.id && selectionHostId(sel) === hid) {
      nav.select(null, { replace: true });
    }
  };
}

export function useDeleteRoom() {
  const daemon = useDaemon();
  const nav = useNavigation();
  return async (room: RoomSummary, opts: { hostId?: string } = {}) => {
    const hid = normalizeHostId(opts.hostId);
    try {
      await daemon.apiFor(hid).deleteRoom(room.id);
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
    daemon.update((d) => removeRoom(d, room.id), hid);
    clearComposerDraft(composerDraftKey({ id: hid }, "room", room.id));
    const sel = nav.selection();
    if (sel?.kind === "room" && sel.id === room.id && selectionHostId(sel) === hid) {
      nav.select(null, { replace: true });
    }
  };
}

export function DeleteSessionOverlay(props: { session: SessionSummary | null; hostId?: string; onClose: () => void }) {
  const toasts = useToasts();
  const deleteSession = useDeleteSession();
  const [removeWorktree, setRemoveWorktree] = createSignal(false);
  const [deleting, setDeleting] = createSignal(false);

  createEffect(
    () => props.session?.id,
    () => void setRemoveWorktree(false),
  );

  async function confirm() {
    const target = props.session;
    if (!target || deleting()) return;
    setDeleting(true);
    try {
      await deleteSession(target, { cleanupWorktree: removeWorktree(), hostId: props.hostId });
      props.onClose();
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Overlay
      open={props.session !== null}
      onOpenChange={(open) => {
        if (!open && !deleting()) props.onClose();
      }}
      title="Delete session"
      description={props.session ? `${agentShortName(props.session.agent)} · ${props.session.status}` : undefined}
      size="sm"
    >
      <Show when={props.session}>
        {(sess) => (
          <div data-delete-session={sess().id} class="space-y-4 pb-2">
            <div class="space-y-1.5 rounded-xl border border-border bg-background p-3">
              <div class="break-words text-sm font-semibold text-foreground">{sess().title || folderName(sess().cwd)}</div>
              <div class="break-all font-mono text-[11px] text-muted-foreground">{sess().cwd}</div>
              <Show when={sess().last_error}>
                {(err) => <div class="break-words pt-1 text-xs text-status-error">Error: {err()}</div>}
              </Show>
            </div>
            <p class="text-xs leading-relaxed text-muted-foreground">
              This stops the agent process (if running) and permanently deletes this session and its chat history from
              Leash.
            </p>
            <Show when={sess().worktree_path}>
              <label class="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border bg-background p-3">
                <input
                  type="checkbox"
                  checked={removeWorktree()}
                  onChange={(e) => setRemoveWorktree(e.currentTarget.checked)}
                  class="mt-0.5 h-4 w-4 rounded border-border accent-status-error"
                />
                <div class="min-w-0 text-xs">
                  <div class="font-medium text-foreground">Also remove isolated git worktree</div>
                  <div class="mt-0.5 break-all font-mono text-[11px] text-muted-foreground">
                    {sess().worktree_branch || sess().worktree_path}
                  </div>
                </div>
              </label>
            </Show>
            <div class="flex gap-2">
              <UiButton variant="secondary" size="lg" class="flex-1" disabled={deleting()} onClick={() => props.onClose()}>
                Cancel
              </UiButton>
              <UiButton variant="destructive" size="lg" class="flex-1" disabled={deleting()} onClick={() => void confirm()}>
                {deleting() ? (
                  <>
                    <LeashLoader class="h-5 w-5" />
                    Deleting…
                  </>
                ) : (
                  "Delete session"
                )}
              </UiButton>
            </div>
          </div>
        )}
      </Show>
    </Overlay>
  );
}

export function DeleteRoomOverlay(props: { room: RoomSummary | null; hostId?: string; onClose: () => void }) {
  const toasts = useToasts();
  const deleteRoom = useDeleteRoom();
  const [deleting, setDeleting] = createSignal(false);

  async function confirm() {
    const target = props.room;
    if (!target || deleting()) return;
    setDeleting(true);
    try {
      await deleteRoom(target, { hostId: props.hostId });
      props.onClose();
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Overlay
      open={props.room !== null}
      onOpenChange={(open) => {
        if (!open && !deleting()) props.onClose();
      }}
      title="Delete room"
      description={props.room ? `${props.room.members.length} bot(s)` : undefined}
      size="sm"
    >
      <Show when={props.room}>
        {(rm) => (
          <div data-delete-room={rm().id} class="space-y-4 pb-2">
            <div class="space-y-1 rounded-xl border border-border bg-background p-3">
              <div class="break-words text-sm font-semibold text-foreground">{rm().title || folderName(rm().cwd)}</div>
              <div class="break-all font-mono text-[11px] text-muted-foreground">{rm().cwd}</div>
            </div>
            <p class="text-xs leading-relaxed text-muted-foreground">
              This stops all active bots in this room and permanently deletes the room and its shared message log.
              Reusable bot personas are kept.
            </p>
            <div class="flex gap-2">
              <UiButton variant="secondary" size="lg" class="flex-1" disabled={deleting()} onClick={() => props.onClose()}>
                Cancel
              </UiButton>
              <UiButton variant="destructive" size="lg" class="flex-1" disabled={deleting()} onClick={() => void confirm()}>
                {deleting() ? (
                  <>
                    <LeashLoader class="h-5 w-5" />
                    Deleting…
                  </>
                ) : (
                  "Delete room"
                )}
              </UiButton>
            </div>
          </div>
        )}
      </Show>
    </Overlay>
  );
}
