import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import "../../../apps/desktop-ui/src/index.css";
import type { SessionSummary, TimelineItem } from "../src/daemon/generated/protocol";
import { LeashUi } from "../src/features/LeashUi";
import { COMPOSER_DRAFTS_STORAGE_KEY, clearAllInMemoryDraftAttachments } from "../src/lib/composer-drafts";
import { FakeWebSocket, fakeConnection, fakePlatform, type FakeDaemonOptions } from "./fake-daemon";
import { session } from "./fixtures";

let container: HTMLDivElement;
let dispose: (() => void) | undefined;

const $ = (selector: string, root: ParentNode = document) => root.querySelector<HTMLElement>(selector);

function makeHistory(count: number): TimelineItem[] {
  const items: TimelineItem[] = [];
  for (let i = 0; i < count; i++) {
    items.push({
      type: "user_message",
      id: `u-${i}`,
      text: `Prompt number ${i + 1}\n${"details ".repeat(20)}`,
      ts_ms: i * 10 + 1,
    });
    items.push({
      type: "agent_message",
      id: `m-${i}`,
      text: `Answer number ${i + 1}\n\n${"response paragraph ".repeat(24)}`,
      ts_ms: i * 10 + 2,
    });
  }
  return items;
}

function distanceFromBottom(el: HTMLElement): number {
  return el.scrollHeight - el.scrollTop - el.clientHeight;
}

function mount(options: FakeDaemonOptions) {
  const platform = fakePlatform();
  const connection = fakeConnection(platform, options);
  dispose = render(() => <LeashUi platform={platform} connection={connection} />, container);
}

beforeEach(() => {
  localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
  clearAllInMemoryDraftAttachments();
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  container = document.createElement("div");
  container.style.height = "600px";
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

describe("chat auto-scroll", () => {
  test("sticks to bottom after sending a prompt as status, tool calls and messages arrive, and respects user scroll-up", async () => {
    const s1: SessionSummary = session("s1", { title: "Scroll test", cwd: "/work/a", agent: "claude", status: "idle" });
    history.replaceState(null, "", "#/session/s1");
    mount({
      sessions: [s1],
      timeline: makeHistory(8),
      handle: (req) => {
        if (req.method === "POST" && req.path === "/api/sessions/s1/prompt") {
          return { queued: false, queue_length: 0 };
        }
        return undefined;
      },
    });

    const ws = await vi.waitFor(() => {
      const latest = FakeWebSocket.latest();
      expect(latest).toBeDefined();
      return latest!;
    });
    ws.open();

    const scroll = await vi.waitFor(() => {
      const el = $('[data-session-chat="s1"] .scroll-touch');
      expect(el).not.toBeNull();
      expect(el!.scrollHeight).toBeGreaterThan(el!.clientHeight + 200);
      return el!;
    });

    // Starts pinned at bottom
    await vi.waitFor(() => expect(distanceFromBottom(scroll)).toBeLessThan(8));

    // User scrolls up to read earlier messages -> unpins and shows "Latest"
    scroll.scrollTop = 40;
    scroll.dispatchEvent(new Event("scroll"));
    flush();
    await vi.waitFor(() => expect(scroll.scrollTop).toBe(40));
    expect($('[data-session-chat="s1"]')?.textContent).toContain("Latest");

    // User sends a new prompt -> snaps to bottom and sticks
    const box = $('[data-session-chat="s1"] [data-prompt-input]') as HTMLTextAreaElement;
    box.value = "Run checks";
    box.dispatchEvent(new InputEvent("input", { bubbles: true }));
    flush();
    $('[data-session-chat="s1"] [aria-label="Send prompt"]')!.click();
    flush();

    await vi.waitFor(() => expect(distanceFromBottom(scroll)).toBeLessThan(8));

    // Daemon emits user message, status -> running ("Working…"), tool calls, and agent output
    ws.emit({
      type: "timeline_item",
      session_id: "s1",
      item: { type: "user_message", id: "u-new", text: "Run checks", ts_ms: 1000 },
    });
    ws.emit({
      type: "session_updated",
      session: { ...s1, status: "running" },
    });
    ws.emit({
      type: "timeline_item",
      session_id: "s1",
      item: {
        type: "tool_call",
        tool_call_id: "tc-1",
        title: "Running cargo test",
        kind: "execute",
        status: "in_progress",
        raw_input: null,
        raw_output: null,
        ts_ms: 1001,
      },
    });
    ws.emit({
      type: "timeline_item",
      session_id: "s1",
      item: {
        type: "agent_message",
        id: "m-new",
        text: "Running the full test suite now.\n\n".repeat(8),
        ts_ms: 1002,
      },
    });
    flush();

    await vi.waitFor(() => expect($('[data-session-chat="s1"]')?.textContent).toContain("Working…"));
    const working = $('[data-session-chat="s1"] [data-chat-working]')!;
    const workingLoader = working.querySelector<HTMLImageElement>("[data-leash-loader]");
    expect(workingLoader).not.toBeNull();
    expect(workingLoader!.nextElementSibling?.textContent).toBe("Working…");
    expect(workingLoader!.dataset.loaderTheme).toBe(document.documentElement.dataset.theme);
    expect(working.className).toContain("text-foreground/75");
    expect(working.className).not.toContain("text-status-running");
    await vi.waitFor(() => expect(distanceFromBottom(scroll)).toBeLessThan(8));

    // Now user scrolls up while the agent is still working -> must NOT force-scroll back down
    scroll.scrollTop = 60;
    scroll.dispatchEvent(new Event("scroll"));
    flush();

    ws.emit({
      type: "timeline_item",
      session_id: "s1",
      item: {
        type: "tool_call",
        tool_call_id: "tc-2",
        title: "Running vitest",
        kind: "execute",
        status: "completed",
        raw_input: null,
        raw_output: null,
        ts_ms: 1003,
      },
    });
    ws.emit({
      type: "timeline_item",
      session_id: "s1",
      item: {
        type: "agent_message",
        id: "m-new-2",
        text: "All checks passed.\n\n".repeat(10),
        ts_ms: 1004,
      },
    });
    flush();

    await new Promise((r) => setTimeout(r, 60));
    expect(scroll.scrollTop).toBe(60);
    expect(distanceFromBottom(scroll)).toBeGreaterThan(200);
  });
});
