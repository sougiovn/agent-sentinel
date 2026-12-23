import { describe, expect, test } from "vitest";
import { createSignal, flush } from "solid-js";
import "../../../apps/desktop-ui/src/index.css";
import { CreateRoomOverlay } from "../src/features/rooms/CreateRoomOverlay";
import { mentionSuggestions, roomTargetHandles } from "../src/features/rooms/mentions";
import { PromoteRoomOverlay } from "../src/features/rooms/PromoteRoomOverlay";
import { LeashShell } from "../src/app/LeashApp";
import type { BotProfile, RoomDetail, RoomMemberSummary, RoomMessage, RoomSummary } from "../src/daemon/generated/protocol";
import { BotsManagerProvider } from "../src/features/bots/BotsManager";
import { createBotsManagerController } from "../src/features/bots/controller";
import { roomsSlot } from "../src/features/rooms/RoomDetailPane";
import { sessionsShellView } from "../src/features/sessions/SessionsView";
import { room, roomMessage, session } from "./fixtures";
import {
  $,
  $$,
  button,
  findButton,
  mountAdmin,
  openStream,
  sent,
  tap,
  typeInto,
  useAdminTestEnv,
  waitFor,
  wide,
  type Routes,
} from "./helpers-admin";

useAdminTestEnv();

function member(handle: string, extra: Partial<RoomMemberSummary> = {}): RoomMemberSummary {
  return {
    room_id: "r1",
    bot_id: `bot-${handle}`,
    handle,
    name: handle[0]!.toUpperCase() + handle.slice(1),
    avatar: "🤖",
    color: "sky",
    role: `${handle} role`,
    agent: "claude",
    session_id: `m-${handle}`,
    last_seen_seq: 0,
    joined_at_ms: 0,
    status: "idle",
    mode: null,
    pending_approvals: 0,
    ...extra,
  } as RoomMemberSummary;
}

const MEMBERS = [member("architect"), member("rust", { color: "amber" })];

function roomWith(extra: Partial<RoomSummary> = {}): RoomSummary {
  return room("r1", { title: "Auth room", cwd: "/work/auth", members: MEMBERS, max_bot_hops: 6, ...extra });
}

function botMessage(id: string, handle: string, text: string): RoomMessage {
  return { ...roomMessage("r1", id, "bot"), sender_handle: handle, sender_name: handle, text, seq: 2 };
}

const BOTS: BotProfile[] = [
  { id: "bot-architect", slug: "architect", name: "Architect", avatar: "🏗️", color: "sky", agent: "claude" } as BotProfile,
  { id: "bot-reviewer", slug: "reviewer", name: "Reviewer", avatar: "🔍", color: "violet", agent: "codex", role: "" } as BotProfile,
];

function routesFor(summary: RoomSummary, messages: RoomMessage[] = []): Routes {
  const detail: RoomDetail = { room: summary, messages, approvals: [], elicitations: [], artifacts: [] };
  return {
    "GET /api/rooms": [summary],
    "GET /api/rooms/r1": detail,
    "GET /api/bots": BOTS,
    "POST /api/rooms/r1/messages": (req: { body: unknown }) => ({
      message: { ...roomMessage("r1", "sent", "human"), text: (req.body as { text: string }).text },
      dispatched_handles: [],
      passive: false,
    }),
    "POST /api/rooms/r1/continue": { ...summary, handoff_paused: null },
    "POST /api/rooms/r1/members": { ...summary, members: [...summary.members, member("reviewer")] },
  };
}

function mountRoom(summary = roomWith(), messages: RoomMessage[] = []) {
  history.replaceState(null, "", "#/room/r1");
  const bots = createBotsManagerController();
  return mountAdmin(
    () => (
      <BotsManagerProvider controller={bots}>
        <LeashShell views={[sessionsShellView()]} />
      </BotsManagerProvider>
    ),
    {
      routes: routesFor(summary, messages),
      slots: { rooms: roomsSlot({ openBotsManager: bots.open }) },
    },
  );
}

async function roomInput(): Promise<HTMLTextAreaElement> {
  return waitFor(() => {
    const el = $('[data-room-chat="r1"] [data-room-input]') as HTMLTextAreaElement | null;
    expect(el).not.toBeNull();
    return el!;
  });
}

describe("room chat", () => {
  test("#/room/{id} opens the room in the sessions view", async () => {
    mountRoom(roomWith(), [botMessage("m1", "architect", "Hello from the architect")]);
    await roomInput();
    await waitFor(() => expect($('[data-room-message="m1"]')?.textContent).toContain("Hello from the architect"));
    if (wide()) {
      expect($('[data-room-chat="r1"] h1')).toBeNull();
      expect($('[data-room-chat="r1"] [data-room-title-trigger]')).toBeNull();
      expect($('[data-room-chat="r1"] [data-segment-tab]')).toBeNull();
      expect($('[data-room-chat="r1"] [aria-label="Back to sessions"]')).toBeNull();
      expect($('[data-room-chat="r1"] [data-session-drawer-trigger="true"]')).toBeNull();
      expect($("[data-shell-header-actions] [data-chat-actions-trigger]")).not.toBeNull();
      expect($("[data-chat-context]")).toBeNull();
    } else {
      expect($('[data-room-chat="r1"] h1')?.textContent).toBe("Auth room");
      expect($('[data-room-chat="r1"] [data-segment-tab]')).toBeNull();
      expect($('[data-room-chat="r1"] [aria-label="Back to sessions"]')).not.toBeNull();
    }
  });

  test("mentions in room messages are styled inline with bot colors instead of listed below", async () => {
    const message: RoomMessage = {
      ...roomMessage("r1", "m1", "human"),
      text: "Ask @architect and @RUST please — @nobody a@rust.dev `@rust`",
      mentions: ["architect", "rust"],
    };
    mountRoom(roomWith(), [message]);
    const bubble = await waitFor(() => {
      const el = $('[data-room-message="m1"]');
      expect(el).not.toBeNull();
      return el!;
    });
    const architect = $('[data-room-mention="architect"]', bubble)!;
    expect(architect.textContent).toBe("@architect");
    expect(architect.className).toContain("bg-sky-500/15");
    const rust = $('[data-room-mention="rust"]', bubble)!;
    expect(rust.textContent).toBe("@RUST");
    expect(rust.className).toContain("bg-amber-500/15");
    expect($$("[data-room-mention]", bubble)).toHaveLength(2);
    expect(bubble.querySelector("code")?.textContent).toBe("@rust");
    expect($('[data-room-mention="nobody"]', bubble)).toBeNull();
    expect(bubble.textContent).not.toContain("→ @");
  });

  test("inline mention styling tolerates invisible zero-width characters after @", async () => {
    const message: RoomMessage = {
      ...botMessage("m1", "rust", "Approved.\n\n@\u200Barchitect please publish, and ignore `@\u200Brust`."),
      mentions: ["architect"],
    };
    mountRoom(roomWith(), [message]);
    const bubble = await waitFor(() => {
      const el = $('[data-room-message="m1"]');
      expect(el).not.toBeNull();
      return el!;
    });
    const architect = $('[data-room-mention="architect"]', bubble)!;
    expect(architect).not.toBeNull();
    expect(architect.className).toContain("bg-sky-500/15");
    expect($$("[data-room-mention]", bubble)).toHaveLength(1);
    expect(bubble.querySelector("code")?.textContent).toBe("@\u200Brust");
  });

  test("wide room topbar aggregates bot usage in the context ring and opens token stats", async () => {
    if (!wide()) return;
    const members = [
      member("architect", {
        usage: { context_used: 30_000, context_size: 100_000, input_tokens: 5_000, output_tokens: 1_000, total_tokens: 6_000 },
      }),
      member("rust", {
        usage: { context_used: 50_000, context_size: 100_000, input_tokens: 8_000, output_tokens: 2_000, total_tokens: 10_000 },
      }),
    ];
    mountRoom(roomWith({ members }));
    await roomInput();
    const context = await waitFor(() => {
      const el = $("[data-shell-header-actions] [data-chat-context]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(context.textContent?.trim()).toBe("40%");
    tap(context);
    const popover = await waitFor(() => {
      const el = $("[data-context-usage-popover]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect($('[data-overlay="dialog"]')).toBeNull();
    const overlay = await waitFor(() => {
      const el = $("[data-room-context-usage-overlay]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(popover.querySelector("h2")).toBeNull();
    expect(popover.textContent).not.toContain("Context usage");
    expect(overlay.textContent).toContain("80.0k / 200k tokens");
    expect(overlay.textContent).toContain("40%");
    expect(overlay.textContent).toContain("13.0k");
    expect(overlay.textContent).toContain("Input");
    const architect = $('[data-room-context-member="architect"]', overlay)!;
    expect(architect.textContent).toContain("30.0k / 100k tokens");
    expect(architect.textContent).toContain("30%");
    const rust = $('[data-room-context-member="rust"]', overlay)!;
    expect(rust.textContent).toContain("50.0k / 100k tokens");
    expect(rust.textContent).toContain("50%");
  });

  test("deleting the whole room message restores the centered one-line composer", async () => {
    if (wide()) return;
    mountRoom();
    const input = await roomInput();
    const initial = input.getBoundingClientRect();
    typeInto(input, "Line one\nLine two\nLine three");
    expect(input.getBoundingClientRect().height).toBeGreaterThan(initial.height);
    typeInto(input, "");
    await waitFor(() => expect(input.style.height).toBe(""));
    const restored = input.getBoundingClientRect();
    expect(Math.abs(restored.height - initial.height)).toBeLessThan(1);
    const attach = $('[data-room-composer] [aria-label="Attach image or text file"]')!.getBoundingClientRect();
    expect(Math.abs((attach.top + attach.bottom) / 2 - (restored.top + restored.bottom) / 2)).toBeLessThan(2);
  });

  test("the room timeline scrolls behind its floating composer", async () => {
    mountRoom(roomWith(), [botMessage("m1", "architect", "Hello from the architect")]);
    await roomInput();
    const surface = $("[data-room-surface]")!;
    const panel = surface.closest('[data-segment-panel="chat"]') as HTMLElement;
    const dock = $("[data-composer-dock]", panel)!;
    const fade = $("[data-composer-fade]", panel)!;
    const scroll = panel.querySelector(".scroll-touch") as HTMLElement;

    const dockHeight = await waitFor(() => {
      const h = parseFloat(getComputedStyle(panel).getPropertyValue("--chat-dock-height"));
      expect(h).toBeGreaterThan(0);
      return h;
    });

    const panelRect = panel.getBoundingClientRect();
    const scrollRect = scroll.getBoundingClientRect();
    const dockRect = dock.getBoundingClientRect();

    expect(Math.abs(scrollRect.bottom - panelRect.bottom)).toBeLessThan(1);
    expect(scrollRect.bottom - dockRect.top).toBeCloseTo(dockHeight, 0);
    expect(getComputedStyle(dock).position).toBe("absolute");
    expect(getComputedStyle(dock).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(fade.getBoundingClientRect().height).toBeCloseTo(dockHeight, 0);
    expect(parseFloat(getComputedStyle(scroll).paddingBottom)).toBeGreaterThan(dockHeight);
  });

  test("the room header floats over the timeline with its own fade", async () => {
    mountRoom();
    await roomInput();
    const chat = $('[data-room-chat="r1"]')!;
    const header = $("[data-room-header]", chat)!;
    const content = header.nextElementSibling as HTMLElement;
    const panel = $('[data-segment-panel="chat"]', content)!;
    const scroll = panel.querySelector(".scroll-touch") as HTMLElement;
    const fade = $("[data-header-fade]", content)!;

    const headerHeight = await waitFor(() => {
      const h = parseFloat(getComputedStyle(content).getPropertyValue("--chat-header-height"));
      expect(h).toBeGreaterThan(0);
      return h;
    });

    const chatRect = chat.getBoundingClientRect();
    const scrollRect = scroll.getBoundingClientRect();

    expect(getComputedStyle(header).position).toBe("absolute");
    expect(getComputedStyle(header).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(Math.abs(header.getBoundingClientRect().height - headerHeight)).toBeLessThan(1);
    if (wide()) {
      expect($("[data-room-title-trigger]", chat)).toBeNull();
      expect($("[data-segment-tab]", chat)).toBeNull();
    } else {
      const pillRect = $("[data-room-title-trigger]", chat)!.getBoundingClientRect();
      expect(Math.abs((pillRect.left + pillRect.right) / 2 - (chatRect.left + chatRect.right) / 2)).toBeLessThan(2);
    }
    expect(scrollRect.top).toBeCloseTo(chatRect.top, 0);
    expect(parseFloat(getComputedStyle(scroll).paddingTop)).toBeGreaterThan(headerHeight);
    expect(fade.getBoundingClientRect().height).toBeCloseTo(headerHeight, 0);
  });

  test("sends the message with the members it @mentions as target_handles", async () => {
    const { requests } = mountRoom();
    const input = await roomInput();
    typeInto(input, "@rust check this, cc @Architect and @nobody (mail me@host.dev)");
    tap($('[data-room-composer] button[aria-label="Send room message"]')!);
    await waitFor(() => expect(sent("POST", "/api/rooms/r1/messages", requests)).toHaveLength(1));
    const body = sent("POST", "/api/rooms/r1/messages", requests)[0]!.body as Record<string, unknown>;
    expect(body.text).toBe("@rust check this, cc @Architect and @nobody (mail me@host.dev)");
    expect(body.target_handles).toEqual(["rust", "architect"]);
  });

  test("sends text-file attachments with the room message", async () => {
    const { requests } = mountRoom();
    const input = await roomInput();
    const attach = $("[data-room-attach-input]") as HTMLInputElement;
    const files = new DataTransfer();
    files.items.add(new File(["room file body"], "notes.md", { type: "text/markdown" }));
    attach.files = files.files;
    attach.dispatchEvent(new Event("change", { bubbles: true }));

    const chip = await waitFor(() => {
      const el = $('[data-room-composer] [data-file-attachment]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(chip.textContent).toContain("notes.md");

    typeInto(input, "check this");
    tap($('[data-room-composer] button[aria-label="Send room message"]')!);
    await waitFor(() => expect(sent("POST", "/api/rooms/r1/messages", requests)).toHaveLength(1));
    const body = sent("POST", "/api/rooms/r1/messages", requests)[0]!.body as {
      text: string;
      files: Array<{ name: string; mime_type: string; data_b64: string }>;
    };
    expect(body.text).toBe("check this");
    expect(body.files).toHaveLength(1);
    expect(body.files[0]!.name).toBe("notes.md");
    expect(body.files[0]!.mime_type).toBe("text/markdown");
    expect(atob(body.files[0]!.data_b64)).toBe("room file body");
  });

  test("@all targets every member", async () => {
    const { requests } = mountRoom();
    const input = await roomInput();
    typeInto(input, "@all standup please");
    tap($('[data-room-composer] button[aria-label="Send room message"]')!);
    await waitFor(() => expect(sent("POST", "/api/rooms/r1/messages", requests)).toHaveLength(1));
    expect((sent("POST", "/api/rooms/r1/messages", requests)[0]!.body as { target_handles: string[] }).target_handles).toEqual([
      "architect",
      "rust",
    ]);
  });

  test("typing @ offers the members and @all; picking one completes the handle", async () => {
    mountRoom();
    const input = await roomInput();
    typeInto(input, "hey @");
    await waitFor(() =>
      expect($$("[data-mention-choice]").map((el) => el.dataset.mentionChoice)).toEqual(["architect", "rust", "all"]),
    );
    typeInto(input, "hey @ru");
    await waitFor(() => expect($$("[data-mention-choice]").map((el) => el.dataset.mentionChoice)).toEqual(["rust"]));
    tap($('[data-mention-choice="rust"]')!);
    await waitFor(() => expect(input.value).toBe("hey @rust "));
    expect($("[data-mention-autocomplete]")).toBeNull();
  });

  test("a quick-mention chip tags the bot", async () => {
    mountRoom();
    const input = await roomInput();
    typeInto(input, "@");
    tap($('[data-quick-mention="architect"]')!);
    await waitFor(() => expect(input.value).toBe("@architect "));
  });

  test("replying to a bot tags it and sends reply_to_msg_id", async () => {
    const { requests } = mountRoom(roomWith(), [botMessage("m1", "architect", "Plan ready")]);
    const input = await roomInput();
    await waitFor(() => expect($('[data-reply-to="m1"]')).not.toBeNull());
    tap($('[data-reply-to="m1"]')!);
    await waitFor(() => expect($('[data-reply-banner="m1"]')).not.toBeNull());
    await waitFor(() => expect(input.value).toBe("@architect "));
    typeInto(input, `${input.value}go ahead`);
    tap($('[data-room-composer] button[aria-label="Send room message"]')!);
    await waitFor(() => expect(sent("POST", "/api/rooms/r1/messages", requests)).toHaveLength(1));
    const body = sent("POST", "/api/rooms/r1/messages", requests)[0]!.body as Record<string, unknown>;
    expect(body.reply_to_msg_id).toBe("m1");
    expect(body.target_handles).toEqual(["architect"]);
    expect($("[data-reply-banner]")).toBeNull();
  });

  test("a room message shows its text-file attachments", async () => {
    const message = {
      ...roomMessage("r1", "m1", "human"),
      text: "see the notes",
      files: [{ name: "notes.txt", mime_type: "text/plain", size: 5 }],
    };
    mountRoom(roomWith(), [message]);
    await roomInput();
    const chip = await waitFor(() => {
      const el = $('[data-room-message="m1"] [data-file-attachment]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(chip.textContent).toContain("notes.txt");
  });

  test("a bot's streamed reply shows live, with its tool call", async () => {
    mountRoom(roomWith({ active_handle: "rust" }));
    await roomInput();
    const ws = await openStream();
    ws.emit({ type: "room_bot_stream", room_id: "r1", handle: "rust", session_id: "m-rust", message_id: "x1", kind: "agent_message", delta: "Looking at ", ts_ms: 1 });
    ws.emit({ type: "room_bot_stream", room_id: "r1", handle: "rust", session_id: "m-rust", message_id: "x1", kind: "agent_message", delta: "the borrow checker", ts_ms: 2 });
    const live = await waitFor(() => {
      const el = $('[data-room-live-stream="rust"]');
      expect(el?.textContent).toContain("Looking at the borrow checker");
      return el!;
    });
    expect(live.textContent).toContain("working…");
    const workingLabel = [...live.querySelectorAll("span")].find((span) => span.textContent === "working…");
    expect(workingLabel?.className).toContain("text-foreground/75");
    expect(workingLabel?.className).not.toContain("text-status-running");
    expect(live.querySelector("[data-leash-loader]")).not.toBeNull();
    // The finished reply replaces the live bubble.
    ws.emit({ type: "room_message_added", room_id: "r1", message: botMessage("m9", "rust", "Done: fixed the lifetimes") });
    await waitFor(() => expect($('[data-room-message="m9"]')).not.toBeNull());
    expect($("[data-room-live-stream]")).toBeNull();
  });

  test("the room composer swaps its arrow for stop while a bot works", async () => {
    mountRoom(roomWith({ active_handle: "rust" }));
    const input = await roomInput();
    await waitFor(() =>
      expect($('[data-room-composer] button[aria-label="Stop all room bots"]')).not.toBeNull(),
    );
    expect($('[data-room-composer] button[aria-label="Send room message"]')).toBeNull();

    // Typing brings the arrow back so the message can be sent.
    typeInto(input, "one more thing");
    await waitFor(() =>
      expect($('[data-room-composer] button[aria-label="Send room message"]')).not.toBeNull(),
    );
    expect($('[data-room-composer] button[aria-label="Stop all room bots"]')).toBeNull();
  });

  test("a paused hand-off offers Continue, which resumes it", async () => {
    const { requests } = mountRoom(roomWith({ handoff_paused: { trigger_seq: 4, hop_count: 6, pending_handles: ["rust"] } }));
    await roomInput();
    const card = await waitFor(() => {
      const el = $("[data-room-handoff-paused]");
      expect(el?.textContent).toContain("@rust");
      return el!;
    });
    tap(button(/^Continue/, card));
    await waitFor(() => expect(sent("POST", "/api/rooms/r1/continue", requests)).toHaveLength(1));
    await waitFor(() => expect($("[data-room-handoff-paused]")).toBeNull());
  });

  test("a swipe to the right on a message starts a reply", async () => {
    mountRoom(roomWith(), [botMessage("m1", "architect", "Swipe me")]);
    const input = await roomInput();
    const bubble = await waitFor(() => {
      const el = $('[data-room-message="m1"]');
      expect(el).not.toBeNull();
      return el!;
    });
    const touch = (x: number) => new Touch({ identifier: 1, target: bubble, clientX: x, clientY: 200 });
    bubble.dispatchEvent(new TouchEvent("touchstart", { touches: [touch(100)], bubbles: true }));
    bubble.dispatchEvent(new TouchEvent("touchmove", { touches: [touch(130)], bubbles: true }));
    bubble.dispatchEvent(new TouchEvent("touchmove", { touches: [touch(180)], bubbles: true }));
    bubble.dispatchEvent(new TouchEvent("touchend", { touches: [], bubbles: true }));
    await waitFor(() => expect($('[data-reply-banner="m1"]')).not.toBeNull());
    await waitFor(() => expect(input.value).toBe("@architect "));
  });

  test("the room info lists the members and adds a bot", async () => {
    const { requests } = mountRoom();
    await roomInput();
    if (wide()) {
      tap($("[data-chat-actions-trigger]")!);
      expect($('[data-room-chat="r1"] [data-chat-actions-panel]')).not.toBeNull();
      expect($('[role="dialog"]')).toBeNull();
      // Escape closes the open actions rail from the room composer.
      const input = await roomInput();
      input.focus();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      flush();
      await waitFor(() => expect($('[data-room-chat="r1"] [data-chat-actions-panel]')).toBeNull());
      tap($("[data-chat-actions-trigger]")!);
      expect($('[data-room-chat="r1"] [data-chat-actions-panel]')).not.toBeNull();
      tap(await findButton("+ Add / manage room bots"));
    } else {
      tap($('[data-room-chat="r1"] [data-room-title-trigger]')!);
    }
    const info = await waitFor(() => {
      const el = $('[data-room-info="r1"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect($$("[data-room-member]", info).map((el) => el.dataset.roomMember)).toEqual(["architect", "rust"]);
    if (!wide()) tap(button("+ Add bot", info));
    const add = await waitFor(() => {
      const el = $('[data-add-bot="bot-reviewer"]', info);
      expect(el).not.toBeNull();
      return el!;
    });
    // The architect is already a member, so only the reviewer is offered.
    expect($('[data-add-bot="bot-architect"]', info)).toBeNull();
    tap(add);
    await waitFor(() => expect(sent("POST", "/api/rooms/r1/members", requests)).toHaveLength(1));
    expect(sent("POST", "/api/rooms/r1/members", requests)[0]!.body).toEqual({ bot_id: "bot-reviewer" });
    await waitFor(() => expect($('[data-room-member="reviewer"]', info)).not.toBeNull());
  });
});

describe("creating rooms", () => {
  function Harness(props: { promote?: boolean }) {
    const [open, setOpen] = createSignal(true);
    return (
      <>
        <LeashShell views={[sessionsShellView()]} />
        {props.promote ? (
          <PromoteRoomOverlay session={open() ? session("s1", { title: "Solo", cwd: "/work/auth", agent: "claude" }) : null} onClose={() => setOpen(false)} />
        ) : (
          <CreateRoomOverlay open={open()} onOpenChange={setOpen} cwd="/work/auth" />
        )}
      </>
    );
  }

  function mountCreate(promote = false) {
    const created = roomWith({ id: "r1" });
    return mountAdmin(() => <Harness promote={promote} />, {
      routes: {
        ...routesFor(created),
        "GET /api/rooms": [],
        "POST /api/rooms": created,
        "POST /api/sessions/s1/promote-room": created,
      },
      slots: { rooms: roomsSlot({ openBotsManager: () => {} }) },
    });
  }

  test("creates a room with the picked bots and hop limit, then opens it", async () => {
    const { requests } = mountCreate();
    const form = await waitFor(() => {
      const el = $("[data-create-room]");
      expect(el).not.toBeNull();
      return el!;
    });
    await waitFor(() => expect($('[data-pick-bot="bot-reviewer"]', form)).not.toBeNull());
    tap($('[data-pick-bot="bot-reviewer"]', form)!);
    tap(button("10", form));
    tap(button("Create room"));
    await waitFor(() => expect(sent("POST", "/api/rooms", requests)).toHaveLength(1));
    expect(sent("POST", "/api/rooms", requests)[0]!.body).toMatchObject({
      cwd: "/work/auth",
      bot_ids: ["bot-reviewer"],
      max_bot_hops: 10,
      concurrency_mode: "serial",
    });
    await waitFor(() => expect(location.hash).toBe("#/room/r1"));
    await roomInput();
  });

  test("promotes a session to a room and opens the room", async () => {
    const { requests } = mountCreate(true);
    await waitFor(() => expect($('[data-promote-room="s1"]')).not.toBeNull());
    tap(button("Convert to room"));
    await waitFor(() => expect(sent("POST", "/api/sessions/s1/promote-room", requests)).toHaveLength(1));
    expect(sent("POST", "/api/sessions/s1/promote-room", requests)[0]!.body).toMatchObject({ additional_bot_ids: [], max_bot_hops: 6 });
    await waitFor(() => expect(location.hash).toBe("#/room/r1"));
  });
});

describe("room mentions", () => {
  test("target handles skip code spans, emails and strangers, and @all expands", () => {
    expect(roomTargetHandles("`@rust` and ```\n@architect\n``` only", MEMBERS)).toEqual([]);
    expect(roomTargetHandles("ask @RUST, not a@architect.dev", MEMBERS)).toEqual(["rust"]);
    expect(roomTargetHandles("ask @\u200Barchitect and `@\u200Brust`", MEMBERS)).toEqual(["architect"]);
    expect(roomTargetHandles("@all go", MEMBERS)).toEqual(["architect", "rust"]);
    expect(roomTargetHandles("hi", MEMBERS, ["@architect", "ghost"])).toEqual(["architect"]);
  });

  test("suggestions offer @all only with several bots", () => {
    expect(mentionSuggestions(MEMBERS, null)).toEqual([]);
    expect(mentionSuggestions(MEMBERS, "").map((s) => s.handle)).toEqual(["architect", "rust", "all"]);
    expect(mentionSuggestions([MEMBERS[0]!], "").map((s) => s.handle)).toEqual(["architect"]);
    expect(mentionSuggestions(MEMBERS, "rus").map((s) => s.handle)).toEqual(["rust"]);
  });
});

function buttons(label: string): HTMLButtonElement[] {
  return [...document.querySelectorAll<HTMLButtonElement>("[data-room-chat] button")].filter((b) => b.textContent?.trim() === label);
}
