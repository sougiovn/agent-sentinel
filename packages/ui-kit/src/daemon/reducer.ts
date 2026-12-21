import type { DaemonEvent } from "./generated/protocol";
import {
  isRoomMemberSession,
  removeRoom,
  removeSession,
  removeTerminal,
  upsertRoom,
  upsertSession,
  upsertTerminal,
  type DaemonState,
  type LiveRoomBotStream,
} from "./state";

/** Lists the reducer can't patch from the event alone; the store refetches them. */
export type RefreshTarget = "status" | "prs" | "projects" | "routines" | "artifacts" | "bots" | "agentCatalogs";

export type DaemonEffect =
  | { type: "refresh"; target: RefreshTarget }
  | { type: "refresh_room"; roomId: string }
  | {
      type: "notify";
      event: string;
      title: string;
      body: string;
      sessionId: string | null;
      url: string | null;
      /** In-app route without `#/`, e.g. `session/{id}`; see `DaemonEvent`'s `link`. */
      link: string | null;
    };

const refresh = (target: RefreshTarget): DaemonEffect => ({ type: "refresh", target });

/**
 * Applies one `/ws` event to the state in place and returns what the store must do that the
 * event can't express (refetches, notifications). Pure apart from mutating `s`.
 */
const REPLAYABLE = new Set<DaemonEvent["type"]>([
  "session_updated",
  "session_removed",
  "approval_requested",
  "approval_resolved",
  "elicitation_requested",
  "elicitation_resolved",
  "session_todos_updated",
  "terminal_updated",
  "terminal_removed",
  "room_updated",
  "room_removed",
  "projects_changed",
  "artifacts_changed",
]);

/**
 * Events whose effect on the lists a refresh replaces is the same however often they're applied,
 * so the store can re-apply them on top of a refresh that was in flight when they arrived.
 */
export function isReplayable(ev: DaemonEvent): boolean {
  return REPLAYABLE.has(ev.type);
}

export function reduceDaemonEvent(s: DaemonState, ev: DaemonEvent): DaemonEffect[] {
  switch (ev.type) {
    case "hello":
      return [];

    case "session_updated":
      // Room member sessions update while their bot works, but stay out of the session list.
      if (!isRoomMemberSession(s, ev.session.id)) upsertSession(s, ev.session);
      // Project summaries/details include live session status and archived state.
      return [refresh("projects")];

    case "session_removed":
      removeSession(s, ev.session_id);
      return [];

    case "timeline_item": {
      const incoming = ev.item;
      const list = (s.timelines[ev.session_id] ??= []);
      if (incoming.type === "tool_call") {
        const idx = list.findIndex(
          (x) => x.type === "tool_call" && x.tool_call_id === incoming.tool_call_id,
        );
        if (idx >= 0) {
          list[idx] = incoming;
          return [];
        }
      }
      list.push(incoming);
      return [];
    }

    case "message_delta": {
      const list = (s.timelines[ev.session_id] ??= []);
      const existing = list.find(
        (x) =>
          (x.type === "agent_message" || x.type === "agent_thought") &&
          x.type === ev.kind &&
          x.id === ev.message_id,
      );
      if (existing?.type === "agent_message" || existing?.type === "agent_thought") {
        existing.text += ev.delta;
      } else {
        list.push({ type: ev.kind, id: ev.message_id, text: ev.delta, ts_ms: ev.ts_ms });
      }
      return [];
    }

    case "approval_requested": {
      const list = (s.approvals[ev.approval.session_id] ??= []);
      if (!list.some((a) => a.request_id === ev.approval.request_id)) list.push(ev.approval);
      // Project attention includes pending approvals.
      return [refresh("projects")];
    }

    case "approval_resolved": {
      const list = s.approvals[ev.session_id];
      if (list) s.approvals[ev.session_id] = list.filter((a) => a.request_id !== ev.request_id);
      for (const item of s.timelines[ev.session_id] ?? []) {
        if (item.type === "permission_request" && item.request_id === ev.request_id) {
          item.resolved_option_id = ev.option_id;
          item.cancelled = ev.option_id === null;
        }
      }
      return [refresh("projects")];
    }

    case "elicitation_requested": {
      const list = (s.elicitations[ev.elicitation.session_id] ??= []);
      if (!list.some((e) => e.request_id === ev.elicitation.request_id)) list.push(ev.elicitation);
      // Project attention includes pending questions.
      return [refresh("projects")];
    }

    case "elicitation_resolved": {
      const list = s.elicitations[ev.session_id];
      if (list) s.elicitations[ev.session_id] = list.filter((e) => e.request_id !== ev.request_id);
      for (const item of s.timelines[ev.session_id] ?? []) {
        if (item.type === "elicitation_request" && item.request_id === ev.request_id) {
          item.resolved_action = ev.action;
          if (ev.action === "accept") item.resolved_content = ev.content ?? null;
        }
      }
      return [refresh("projects")];
    }

    case "session_todos_updated":
      s.todos[ev.session_id] = ev.todos ?? null;
      return [];

    case "queue_updated":
      s.queues[ev.session_id] = ev.queue;
      return [];

    case "terminal_updated":
      upsertTerminal(s, ev.terminal);
      return [];

    case "terminal_removed":
      removeTerminal(s, ev.terminal_id);
      return [];

    // These events carry no payload; status holds the pollers' last-run info, so it is refetched too.
    case "prs_changed":
      return [refresh("prs"), refresh("status"), refresh("projects")];
    case "projects_changed":
      return [refresh("projects")];
    case "artifacts_changed":
      return [refresh("artifacts")];
    case "routines_changed":
      return [refresh("routines"), refresh("status")];
    case "bots_changed":
      return [refresh("bots")];
    case "agent_catalogs_changed":
      return [refresh("agentCatalogs")];

    case "notification":
      return [
        {
          type: "notify",
          event: ev.event,
          title: ev.title,
          body: ev.body,
          sessionId: ev.session_id,
          url: ev.url,
          // `?? null`: a daemon older than protocol 2 sends no link.
          link: ev.link ?? null,
        },
      ];

    case "room_updated":
      upsertRoom(s, ev.room);
      if (!ev.room.active_handle) s.roomStreams[ev.room.id] = null;
      return [];

    case "room_removed":
      removeRoom(s, ev.room_id);
      return [];

    case "room_message_added": {
      const detail = s.roomDetails[ev.room_id];
      if (detail && !detail.messages.some((m) => m.id === ev.message.id)) {
        detail.messages.push(ev.message);
      }
      // The bot's reply has landed, so its live preview is done.
      if (ev.message.sender_kind === "bot") s.roomStreams[ev.room_id] = null;
      return [];
    }

    case "room_bot_stream": {
      const cur = s.roomStreams[ev.room_id];
      const sameTurn = cur && cur.handle === ev.handle && cur.sessionId === ev.session_id;
      let next: LiveRoomBotStream;
      if (sameTurn) {
        let text = cur.text;
        if (ev.kind === "agent_message") {
          // A new message id within one turn is a new paragraph of the reply.
          text = cur.messageId === ev.message_id || !cur.text ? cur.text + ev.delta : `${cur.text}\n\n${ev.delta}`;
        }
        next = {
          ...cur,
          messageId: ev.message_id,
          text,
          thought: ev.kind === "agent_thought" ? cur.thought + ev.delta : cur.thought,
          tsMs: ev.ts_ms,
        };
      } else {
        next = {
          handle: ev.handle,
          sessionId: ev.session_id,
          messageId: ev.message_id,
          text: ev.kind === "agent_message" ? ev.delta : "",
          thought: ev.kind === "agent_thought" ? ev.delta : "",
          latestToolTitle: null,
          tsMs: ev.ts_ms,
        };
      }
      s.roomStreams[ev.room_id] = next;
      return [];
    }

    case "room_bot_tool_call": {
      const item = ev.item;
      if (item.type === "tool_call") {
        const toolTitle = item.title || item.kind || "Running tool";
        const cur = s.roomStreams[ev.room_id];
        s.roomStreams[ev.room_id] =
          cur && cur.handle === ev.handle
            ? { ...cur, latestToolTitle: toolTitle }
            : {
                handle: ev.handle,
                sessionId: ev.session_id,
                messageId: "",
                text: "",
                thought: "",
                latestToolTitle: toolTitle,
                tsMs: item.ts_ms,
              };
        return [];
      }
      // A bot's permission request shows up in the room's approvals, which only a detail fetch has.
      if (item.type === "permission_request" && s.roomDetails[ev.room_id]) {
        return [{ type: "refresh_room", roomId: ev.room_id }];
      }
      return [];
    }

    case "room_handoff_paused": {
      const room = s.rooms.find((x) => x.id === ev.room_id);
      if (room) room.handoff_paused = ev.pause;
      const detail = s.roomDetails[ev.room_id];
      if (detail) detail.room.handoff_paused = ev.pause;
      return [];
    }

    default: {
      // A new Rust event fails typecheck here; at runtime a newer daemon's event is ignored.
      const unhandled: never = ev;
      void unhandled;
      return [];
    }
  }
}
