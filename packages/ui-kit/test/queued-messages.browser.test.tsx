import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import "../../../apps/desktop-ui/src/index.css";
import type { QueuedPrompt, SessionSummary, TimelineItem } from "../src/daemon/generated/protocol";
import { LeashUi } from "../src/features/LeashUi";
import { COMPOSER_DRAFTS_STORAGE_KEY, clearAllInMemoryDraftAttachments } from "../src/lib/composer-drafts";
import { FakeWebSocket, fakeConnection, fakePlatform, type FakeDaemonOptions, type FakeRequest } from "./fake-daemon";
import { session } from "./fixtures";

const wide = window.innerWidth >= 1024;

let container: HTMLDivElement;
let dispose: (() => void) | undefined;
let requests: FakeRequest[];

const $ = (selector: string, root: ParentNode = document) => root.querySelector<HTMLElement>(selector);
const sent = (method: string, path: string) => requests.filter((r) => r.method === method && r.path === path);

function mount(options: FakeDaemonOptions) {
  requests = [];
  const platform = fakePlatform();
  const connection = fakeConnection(platform, { requests, ...options });
  dispose = render(() => <LeashUi platform={platform} connection={connection} />, container);
}

function dispatchTouch(el: HTMLElement, type: "touchstart" | "touchmove" | "touchend", clientX: number, clientY: number) {
  const touch = new Touch({
    identifier: 1,
    target: el,
    clientX,
    clientY,
    pageX: clientX,
    pageY: clientY,
  });
  const active = type === "touchend" ? [] : [touch];
  el.dispatchEvent(
    new TouchEvent(type, {
      touches: active,
      targetTouches: active,
      changedTouches: [touch],
      bubbles: true,
      cancelable: true,
    }),
  );
  flush();
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  localStorage.clear();
  clearAllInMemoryDraftAttachments();
  container = document.createElement("div");
  container.style.width = "100vw";
  container.style.height = "100vh";
  document.body.style.margin = "0";
  document.body.appendChild(container);
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  container.remove();
  vi.unstubAllGlobals();
  localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
  clearAllInMemoryDraftAttachments();
  history.replaceState(null, "", location.pathname + location.search);
});

describe("inline queued prompt bubbles", () => {
  test("stays at the bottom of the chat while tool calls and responses arrive, then transitions to a standard user message when sent", async () => {
    const s1: SessionSummary = session("s1", { status: "running", queued_prompts: 1 });
    const initialTimeline: TimelineItem[] = [
      { type: "user_message", id: "u1", text: "First prompt", ts_ms: 100 },
    ];
    const initialQueue: QueuedPrompt[] = [
      { id: "q1", text: "Queued follow-up", images: [], created_at_ms: 200 },
    ];
    history.replaceState(null, "", "#/session/s1");
    mount({
      sessions: [s1],
      handle: (req) =>
        req.method === "GET" && req.path === "/api/sessions/s1"
          ? { session: s1, timeline: initialTimeline, approvals: [], queued_prompts: initialQueue }
          : undefined,
    });

    const chat = await vi.waitFor(() => {
      const el = $('[data-session-chat="s1"]');
      expect(el).not.toBeNull();
      return el!;
    });

    const queuedRow = await vi.waitFor(() => {
      const el = $('[data-queued-prompt="q1"]', chat);
      expect(el).not.toBeNull();
      return el!;
    });
    expect($('[data-queued-clock] [data-phosphor-icon="clock"]', queuedRow)).not.toBeNull();
    expect($("[data-queued-bubble]", queuedRow)?.getAttribute("aria-disabled")).toBe("true");
    // No paused confirmation while running.
    expect($("[data-queue-paused-confirmation]", chat)).toBeNull();

    // New tool call and agent response stream in ABOVE the queued bubble.
    const ws = FakeWebSocket.instances[0]!;
    ws.emit({
      type: "timeline_item",
      session_id: "s1",
      item: { type: "agent_message", id: "m1", text: "Finished the first step.", ts_ms: 250 },
    } as never);
    flush();

    await vi.waitFor(() => expect($('[data-timeline="agent_message"]', chat)).not.toBeNull());
    const agentEl = $('[data-timeline="agent_message"]', chat)!;
    // Queued bubble stays strictly below incoming agent output in DOM order.
    expect(agentEl.compareDocumentPosition(queuedRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Once dispatched, it leaves the queue and renders as a normal user_message bubble.
    ws.emit({ type: "queue_updated", session_id: "s1", queue: [] } as never);
    ws.emit({
      type: "timeline_item",
      session_id: "s1",
      item: { type: "user_message", id: "u2", text: "Queued follow-up", ts_ms: 300 },
    } as never);
    flush();

    await vi.waitFor(() => expect($('[data-queued-prompt="q1"]', chat)).toBeNull());
    const userMessages = [...chat.querySelectorAll<HTMLElement>('[data-timeline="user_message"]')];
    expect(userMessages.map((el) => el.textContent?.trim())).toEqual(["First prompt", "Queued follow-up"]);
    expect($("[data-queued-clock]", chat)).toBeNull();
  });

  test("desktop shows inline edit/cancel buttons below the bubble; mobile uses swipe-left reveal and full-swipe cancel", async () => {
    const s1: SessionSummary = session("s1", { status: "running", queued_prompts: 2 });
    const initialQueue: QueuedPrompt[] = [
      { id: "q1", text: "Edit me later", images: [], created_at_ms: 100 },
      { id: "q2", text: "Cancel me by full swipe", images: [], created_at_ms: 200 },
    ];
    history.replaceState(null, "", "#/session/s1");
    mount({
      sessions: [s1],
      handle: (req) => {
        if (req.method === "GET" && req.path === "/api/sessions/s1") {
          return { session: s1, timeline: [], approvals: [], queued_prompts: initialQueue };
        }
        if (req.method === "DELETE" && req.path.startsWith("/api/sessions/s1/queue/")) {
          return { removed: true };
        }
        return undefined;
      },
    });

    const chat = await vi.waitFor(() => {
      const el = $('[data-session-chat="s1"]');
      expect(el).not.toBeNull();
      return el!;
    });
    const q1 = await vi.waitFor(() => {
      const el = $('[data-queued-prompt="q1"]', chat);
      expect(el).not.toBeNull();
      return el!;
    });

    if (wide) {
      // Desktop: small inline buttons directly below the bubble, no swipe container.
      const actions = $("[data-queued-actions]", q1);
      expect(actions).not.toBeNull();
      expect($("[data-queued-swipe-actions]", q1)).toBeNull();

      $('button[aria-label="Edit queued prompt"]', actions!)!.click();
      flush();
      await vi.waitFor(() => expect(($("[data-prompt-input]", chat) as HTMLTextAreaElement).value).toBe("Edit me later"));
      expect(sent("DELETE", "/api/sessions/s1/queue/q1")).toHaveLength(1);

      const q2 = $('[data-queued-prompt="q2"]', chat)!;
      $('button[aria-label="Remove queued prompt"]', q2)!.click();
      flush();
      await vi.waitFor(() => expect(sent("DELETE", "/api/sessions/s1/queue/q2")).toHaveLength(1));
    } else {
      // Mobile: no small inline buttons below the bubble; swipe left reveals Edit & Remove.
      expect($("[data-queued-actions]", q1)).toBeNull();
      expect(q1.dataset.swipeOpen).toBe("false");

      const surface = $("[data-queued-swipe-surface]", q1)!;
      dispatchTouch(surface, "touchstart", 300, 120);
      dispatchTouch(surface, "touchmove", 200, 121);
      dispatchTouch(surface, "touchend", 200, 121);

      await vi.waitFor(() => expect(q1.dataset.swipeOpen).toBe("true"));
      const editBtn = $('button[aria-label="Edit queued prompt"]', q1)!;
      editBtn.click();
      flush();
      await vi.waitFor(() => expect(($("[data-prompt-input]", chat) as HTMLTextAreaElement).value).toBe("Edit me later"));
      expect(sent("DELETE", "/api/sessions/s1/queue/q1")).toHaveLength(1);

      // Full-swipe left on q2 cancels/removes immediately.
      const q2 = $('[data-queued-prompt="q2"]', chat)!;
      const surface2 = $("[data-queued-swipe-surface]", q2)!;
      dispatchTouch(surface2, "touchstart", 360, 180);
      dispatchTouch(surface2, "touchmove", 80, 182);
      dispatchTouch(surface2, "touchend", 80, 182);

      await vi.waitFor(() => expect(sent("DELETE", "/api/sessions/s1/queue/q2")).toHaveLength(1));
    }
  });

  test("paused queue shows confirmation flow with Retry, Run next, and Clear", async () => {
    const s1: SessionSummary = session("s1", { status: "idle", queued_prompts: 1 });
    const timeline: TimelineItem[] = [
      { type: "user_message", id: "u1", text: "Stopped prompt", ts_ms: 100 },
    ];
    const queue: QueuedPrompt[] = [
      { id: "q1", text: "Next waiting prompt", images: [], created_at_ms: 200 },
    ];
    history.replaceState(null, "", "#/session/s1");
    mount({
      sessions: [s1],
      handle: (req) => {
        if (req.method === "GET" && req.path === "/api/sessions/s1") {
          return { session: s1, timeline, approvals: [], queued_prompts: queue };
        }
        if (req.method === "POST" && req.path === "/api/sessions/s1/prompt") {
          return { ok: true, queued: true, queue_id: "r1", queued_prompts: 2 };
        }
        if (req.method === "POST" && req.path === "/api/sessions/s1/queue/drain") {
          return { started: true };
        }
        if (req.method === "DELETE" && req.path === "/api/sessions/s1/queue") {
          return { cleared: 1 };
        }
        return undefined;
      },
    });

    const card = await vi.waitFor(() => {
      const el = $("[data-queue-paused-confirmation]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(card.textContent).toContain("Queue paused");

    const findBtn = (label: string) =>
      [...card.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim().includes(label))!;

    findBtn("Retry").click();
    flush();
    await vi.waitFor(() => expect(sent("POST", "/api/sessions/s1/prompt")).toHaveLength(1));
    expect(sent("POST", "/api/sessions/s1/prompt")[0]!.body).toMatchObject({
      text: "Stopped prompt",
      front: true,
    });
    await vi.waitFor(() => expect(findBtn("Run next").disabled).toBe(false));

    findBtn("Run next").click();
    flush();
    await vi.waitFor(() => expect(sent("POST", "/api/sessions/s1/queue/drain")).toHaveLength(1));
    await vi.waitFor(() => expect(findBtn("Clear").disabled).toBe(false));

    findBtn("Clear").click();
    flush();
    await vi.waitFor(() => expect(sent("DELETE", "/api/sessions/s1/queue")).toHaveLength(1));
  });

  test("centers both sent and queued Leash prompts with distinct styling", async () => {
    const s1: SessionSummary = session("s1", { status: "running", queued_prompts: 1 });
    const timeline: TimelineItem[] = [
      { type: "user_message", id: "u1", text: "Fix PR review", source: "pr_fix", ts_ms: 100 },
    ];
    const queue: QueuedPrompt[] = [
      { id: "q1", text: "Run nightly check", source: "routine", images: [], created_at_ms: 200 },
    ];
    history.replaceState(null, "", "#/session/s1");
    mount({
      sessions: [s1],
      handle: (req) =>
        req.method === "GET" && req.path === "/api/sessions/s1"
          ? { session: s1, timeline, approvals: [], queued_prompts: queue }
          : undefined,
    });

    const sentLeash = await vi.waitFor(() => {
      const el = $('[data-timeline="leash_prompt"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(getComputedStyle(sentLeash).justifyContent).toBe("center");

    const queuedLeash = $('[data-queued-prompt="q1"]')!;
    const alignHost = wide ? queuedLeash : $("[data-queued-swipe-surface]", queuedLeash)!;
    expect(wide ? getComputedStyle(alignHost).alignItems : getComputedStyle(alignHost).justifyContent).toBe("center");
  });
});
