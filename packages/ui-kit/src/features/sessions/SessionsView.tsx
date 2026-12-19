import { Match, Switch, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { useNavigation } from "../../app/navigation";
import type { ShellView } from "../../app/LeashApp";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { UiButton } from "../../components/primitives";
import { SplitView } from "../../components/SplitView";
import { useDaemon } from "../../daemon/context";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { clearComposerDraft, composerDraftKey } from "../../lib/composer-drafts";
import { SessionChat } from "../chat/SessionChat";
import { useFeatures, useNewSession } from "../context";
import { firstSessionId, groupSessions, linksBySession } from "./grouping";
import { SessionList } from "./SessionList";

/**
 * `#/sessions` and `#/session/{id}`: the list with the open chat beside it on wide screens, or
 * pushed over it (swipe back from the left edge) on narrow ones.
 */
export function SessionsView() {
  const daemon = useDaemon();
  const nav = useNavigation();
  const bp = useBreakpoint();
  const newSession = useNewSession();
  const { slots } = useFeatures();
  const [swipeBack, setSwipeBack] = createSignal(true);

  const firstId = createMemo(() =>
    firstSessionId(
      groupSessions({
        sessions: daemon.state.sessions,
        links: linksBySession(daemon.state.prs, daemon.state.routines),
        routines: daemon.state.routines,
      }),
    ),
  );

  // A wide layout always has room for a chat, so it opens the latest session instead of an empty pane.
  createEffect(
    () => ({ wide: bp.isWide(), sel: nav.selection(), first: firstId() }),
    ({ wide, sel, first }) => {
      if (wide && !sel && first) nav.select({ kind: "session", id: first }, { replace: true });
    },
  );

  createEffect(
    () => nav.selection()?.id,
    () => void setSwipeBack(true),
  );

  onCleanup(
    daemon.onEvent((ev) => {
      if (ev.type === "session_removed") {
        clearComposerDraft(composerDraftKey(daemon.activeHost(), "session", ev.session_id));
      } else if (ev.type === "room_removed") {
        clearComposerDraft(composerDraftKey(daemon.activeHost(), "room", ev.room_id));
      }
      const sel = nav.selection();
      if (!sel) return;
      const removed =
        (ev.type === "session_removed" && sel.kind === "session" && ev.session_id === sel.id) ||
        (ev.type === "room_removed" && sel.kind === "room" && ev.room_id === sel.id);
      if (removed) nav.select(null, { replace: true });
    }),
  );

  const sessionId = () => {
    const sel = nav.selection();
    return sel?.kind === "session" ? sel.id : null;
  };
  const roomId = () => {
    const sel = nav.selection();
    return sel?.kind === "room" ? sel.id : null;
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
          <Match when={sessionId()} keyed>
            {(id: string) => (
              <SessionChat
                sessionId={id}
                onBack={bp.isWide() ? undefined : () => nav.back()}
                onSegmentChange={(seg) => setSwipeBack(seg === "chat")}
              />
            )}
          </Match>
          <Match when={roomId()} keyed>
            {(id: string) =>
              slots.rooms ? (
                slots.rooms.renderDetail({ roomId: id, onBack: () => nav.back(), setSwipeBack })
              ) : (
                <div class="flex flex-1 items-center justify-center p-6 text-center text-xs text-muted-foreground">
                  Rooms are not available in this app yet.
                </div>
              )
            }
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
