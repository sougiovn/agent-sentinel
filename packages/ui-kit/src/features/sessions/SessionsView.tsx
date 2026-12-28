import { Match, Switch, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { selectionHostId, useNavigation } from "../../app/navigation";
import type { ShellView } from "../../app/LeashApp";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { UiButton } from "../../components/primitives";
import { SplitView } from "../../components/SplitView";
import { useDaemon } from "../../daemon/context";
import { hostKey, normalizeHostId } from "../../daemon/hosts";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { clearComposerDraft, composerDraftKey } from "../../lib/composer-drafts";
import { SessionChat } from "../chat/SessionChat";
import { useFeatures, useNewSession } from "../context";
import { firstSessionId, groupSessions, linksBySession } from "./grouping";
import { SessionList } from "./SessionList";

function splitHostKey(composite: string): { hostId: string; id: string } {
  const idx = composite.indexOf("\0");
  return idx < 0
    ? { hostId: normalizeHostId(null), id: composite }
    : { hostId: composite.slice(0, idx), id: composite.slice(idx + 1) };
}

/**
 * `#/sessions` and `#/session/{id}` (plus `#/host/{hostId}/session/{id}`): the unified multi-host
 * list with the open chat beside it on wide screens, or pushed over it on narrow ones.
 */
export function SessionsView() {
  const daemon = useDaemon();
  const nav = useNavigation();
  const bp = useBreakpoint();
  const newSession = useNewSession();
  const { slots } = useFeatures();
  const [swipeBack, setSwipeBack] = createSignal(true);

  const firstTarget = createMemo<{ id: string; hostId: string } | null>(() => {
    for (const host of daemon.hosts()) {
      const st = daemon.hostStore(host.id)?.state;
      if (!st) continue;
      const id = firstSessionId(
        groupSessions({
          sessions: st.sessions,
          links: linksBySession(st.prs, st.routines),
          routines: st.routines,
        }),
      );
      if (id) return { id, hostId: host.id };
    }
    return null;
  });

  // A wide layout always has room for a chat, so it opens the latest session instead of an empty pane.
  createEffect(
    () => ({ wide: bp.isWide(), sel: nav.selection(), first: firstTarget() }),
    ({ wide, sel, first }) => {
      if (wide && !sel && first) {
        nav.select({ kind: "session", id: first.id, hostId: first.hostId }, { replace: true });
      }
    },
  );

  createEffect(
    () => {
      const sel = nav.selection();
      return sel ? hostKey(sel.hostId, sel.id) : null;
    },
    () => void setSwipeBack(true),
  );

  onCleanup(
    daemon.onEvent((ev, hostId) => {
      const target = { id: hostId, baseUrl: daemon.connection.hostTarget(hostId).baseUrl };
      if (ev.type === "session_removed") {
        clearComposerDraft(composerDraftKey(target, "session", ev.session_id));
      } else if (ev.type === "room_removed") {
        clearComposerDraft(composerDraftKey(target, "room", ev.room_id));
      }
      const sel = nav.selection();
      if (!sel || selectionHostId(sel) !== normalizeHostId(hostId)) return;
      const removed =
        (ev.type === "session_removed" && sel.kind === "session" && ev.session_id === sel.id) ||
        (ev.type === "room_removed" && sel.kind === "room" && ev.room_id === sel.id);
      if (removed) nav.select(null, { replace: true });
    }),
  );

  const sessionComposite = () => {
    const sel = nav.selection();
    return sel?.kind === "session" ? hostKey(sel.hostId, sel.id) : null;
  };
  const roomComposite = () => {
    const sel = nav.selection();
    return sel?.kind === "room" ? hostKey(sel.hostId, sel.id) : null;
  };

  return (
    <SplitView
      railId="sessions"
      list={<SessionList />}
      hasDetail={nav.selection() !== null}
      onBack={() => nav.back()}
      swipeBack={swipeBack()}
      listWidth="w-80 xl:w-96"
      empty={
        <div class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <h2 class="text-base font-semibold">Sessions</h2>
          <p class="max-w-md text-xs text-muted-foreground">
            Start an ACP session (Antigravity, OpenCode, Codex or Claude Code) for structured chat, tool calls and inline
            approvals, or launch a PTY TUI agent.
          </p>
          <UiButton onClick={() => newSession.open()}>+ New agent session</UiButton>
        </div>
      }
      detail={
        <Switch>
          <Match when={sessionComposite()} keyed>
            {(composite: string) => {
              const { hostId, id } = splitHostKey(composite);
              return (
                <SessionChat
                  sessionId={id}
                  hostId={hostId}
                  onBack={bp.isWide() ? undefined : () => nav.back()}
                  onSegmentChange={(seg) => setSwipeBack(seg === "chat")}
                />
              );
            }}
          </Match>
          <Match when={roomComposite()} keyed>
            {(composite: string) => {
              const { hostId, id } = splitHostKey(composite);
              return slots.rooms ? (
                slots.rooms.renderDetail({ roomId: id, hostId, onBack: () => nav.back(), setSwipeBack })
              ) : (
                <div class="flex flex-1 items-center justify-center p-6 text-center text-xs text-muted-foreground">
                  Rooms are not available in this app yet.
                </div>
              );
            }}
          </Match>
        </Switch>
      }
    />
  );
}

export function sessionsShellView(): ShellView {
  const nav = useNavigation();
  const bp = useBreakpoint();
  return {
    id: "sessions",
    label: "Sessions",
    icon: <PhosphorIcon name="chats-circle" class="h-4 w-4" />,
    // Tapping the tab again pops a pushed chat back to the list.
    onReselect: () => {
      if (nav.selection() && !bp.isWide()) nav.back();
    },
    render: () => <SessionsView />,
  };
}
