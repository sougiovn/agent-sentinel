import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import "../../../apps/desktop-ui/src/index.css";
import { LeashUi } from "../src/features/LeashUi";
import {
  COMPOSER_DRAFTS_STORAGE_KEY,
  clearAllInMemoryDraftAttachments,
  composerDraftKey,
  readDraftText,
} from "../src/lib/composer-drafts";
import { FakeWebSocket, fakeConnection, fakePlatform, type FakeDaemonOptions, type FakeRequest } from "./fake-daemon";
import { room, session } from "./fixtures";

let container: HTMLDivElement;
let dispose: (() => void) | undefined;
let requests: FakeRequest[];

const $ = (selector: string, root: ParentNode = document) => root.querySelector<HTMLElement>(selector);
const sent = (method: string, path: string) => requests.filter((r) => r.method === method && r.path === path);

function mount(options: FakeDaemonOptions = {}) {
  requests = [];
  const platform = fakePlatform();
  const connection = fakeConnection(platform, { requests, ...options });
  dispose = render(() => <LeashUi platform={platform} connection={connection} />, container);
}

function unmount() {
  dispose?.();
  dispose = undefined;
}

function typeDraft(box: HTMLTextAreaElement, value: string) {
  box.value = value;
  box.dispatchEvent(new InputEvent("input", { bubbles: true }));
  flush();
}

beforeEach(() => {
  localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
  clearAllInMemoryDraftAttachments();
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  container = document.createElement("div");
  container.style.height = "100vh";
  document.body.appendChild(container);
});

afterEach(() => {
  unmount();
  container.remove();
  vi.unstubAllGlobals();
  localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
  clearAllInMemoryDraftAttachments();
  history.replaceState(null, "", location.pathname + location.search);
});

describe("stateful composer drafts", () => {
  test("session drafts survive remount (resize / restart), stay isolated per session, and clear on send", async () => {
    const s1 = session("s1", { title: "First", cwd: "/work/a", agent: "claude", updated_at_ms: 200 });
    const s2 = session("s2", { title: "Second", cwd: "/work/a", agent: "codex", updated_at_ms: 100 });
    let failSend = false;
    const opts: FakeDaemonOptions = {
      sessions: [s1, s2],
      handle: (req) => {
        if (req.method === "POST" && req.path === "/api/sessions/s1/prompt") {
          if (failSend) {
            return new Response(JSON.stringify({ error: "boom" }), {
              status: 500,
              headers: { "Content-Type": "application/json" },
            });
          }
          return { queued: false, queue_length: 0 };
        }
        return undefined;
      },
    };

    history.replaceState(null, "", "#/session/s1");
    mount(opts);

    const box1 = await vi.waitFor(() => {
      const el = $('[data-session-chat="s1"] [data-prompt-input]') as HTMLTextAreaElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    typeDraft(box1, "Line 1\nLine 2 draft");
    expect(readDraftText(composerDraftKey("local", "session", "s1"))).toBe("Line 1\nLine 2 draft");

    // Attach a text file and verify it survives remount (window resize)
    const attachInput = $('[data-session-chat="s1"] [data-attach-input]') as HTMLInputElement;
    const dt = new DataTransfer();
    dt.items.add(new File(["hello file"], "spec.txt", { type: "text/plain" }));
    attachInput.files = dt.files;
    attachInput.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
    await vi.waitFor(() => expect($('[data-session-chat="s1"]')?.textContent).toContain("spec.txt"));

    // Simulate resize / remount in the same app run: both text and attachment survive
    unmount();
    mount(opts);
    const boxAfterResize = await vi.waitFor(() => {
      const el = $('[data-session-chat="s1"] [data-prompt-input]') as HTMLTextAreaElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(boxAfterResize.value).toBe("Line 1\nLine 2 draft");
    expect($('[data-session-chat="s1"]')?.textContent).toContain("spec.txt");

    // Simulate full app close & restart (in-memory attachments gone, localStorage intact)
    unmount();
    clearAllInMemoryDraftAttachments();
    mount(opts);
    const boxAfterRestart = await vi.waitFor(() => {
      const el = $('[data-session-chat="s1"] [data-prompt-input]') as HTMLTextAreaElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(boxAfterRestart.value).toBe("Line 1\nLine 2 draft");

    // Another session starts clean without inheriting s1's draft
    unmount();
    history.replaceState(null, "", "#/session/s2");
    mount(opts);
    const box2 = await vi.waitFor(() => {
      const el = $('[data-session-chat="s2"] [data-prompt-input]') as HTMLTextAreaElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(box2.value).toBe("");

    // Failed send restores the draft in both the box and localStorage
    unmount();
    history.replaceState(null, "", "#/session/s1");
    failSend = true;
    mount(opts);
    const boxFail = await vi.waitFor(() => {
      const el = $('[data-session-chat="s1"] [data-prompt-input]') as HTMLTextAreaElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(boxFail.value).toBe("Line 1\nLine 2 draft");
    $('[data-session-chat="s1"] [aria-label="Send prompt"]')!.click();
    flush();
    await vi.waitFor(() => expect(sent("POST", "/api/sessions/s1/prompt")).toHaveLength(1));
    await vi.waitFor(() => expect(boxFail.value).toBe("Line 1\nLine 2 draft"));
    expect(readDraftText(composerDraftKey("local", "session", "s1"))).toBe("Line 1\nLine 2 draft");

    // Successful send clears the persisted draft
    failSend = false;
    $('[data-session-chat="s1"] [aria-label="Send prompt"]')!.click();
    flush();
    await vi.waitFor(() => expect(sent("POST", "/api/sessions/s1/prompt")).toHaveLength(2));
    await vi.waitFor(() => expect(boxFail.value).toBe(""));
    expect(readDraftText(composerDraftKey("local", "session", "s1"))).toBe("");
  });

  test("session cards show a gray pencil instead of the status dot while a draft exists", async () => {
    const s1 = session("s1", { title: "Drafting", cwd: "/work/a", updated_at_ms: 100 });
    history.replaceState(null, "", "#/session/s1");
    mount({ sessions: [s1] });
    const box = await vi.waitFor(() => {
      const el = $('[data-session-chat="s1"] [data-prompt-input]') as HTMLTextAreaElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    const row = () => $('[data-session-id="s1"]')!;
    expect($('[data-session-status-slot="dot"]', row())).not.toBeNull();

    typeDraft(box, "Draft prompt");
    await vi.waitFor(() =>
      expect($('[data-session-status-slot="draft"] [data-phosphor-icon="pencil-simple"]', row())).not.toBeNull(),
    );
    expect($('[data-session-status-slot="draft"]', row())?.className).toContain("text-status-idle");
    expect($('[data-session-status-slot="dot"]', row())).toBeNull();

    typeDraft(box, "");
    await vi.waitFor(() => expect($('[data-session-status-slot="dot"]', row())).not.toBeNull());
    expect($('[data-session-status-slot="draft"]', row())).toBeNull();

    const attachInput = $('[data-session-chat="s1"] [data-attach-input]') as HTMLInputElement;
    const dt = new DataTransfer();
    dt.items.add(new File(["hello"], "draft.txt", { type: "text/plain" }));
    attachInput.files = dt.files;
    attachInput.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
    await vi.waitFor(() => expect($('[data-session-status-slot="draft"]', row())).not.toBeNull());
  });

  test("room drafts survive remount and clear on send", async () => {
    const r1 = room("r1", { title: "Design Room", cwd: "/work/a" });
    const opts: FakeDaemonOptions = {
      handle: (req) => {
        if (req.method === "GET" && req.path === "/api/rooms") {
          return [r1];
        }
        if (req.method === "GET" && req.path === "/api/rooms/r1") {
          return { room: r1, messages: [], approvals: [], elicitations: [] };
        }
        if (req.method === "POST" && req.path === "/api/rooms/r1/messages") {
          return { ok: true };
        }
        return undefined;
      },
    };

    history.replaceState(null, "", "#/room/r1");
    mount(opts);

    const box = await vi.waitFor(() => {
      const el = $('[data-room-chat="r1"] [data-room-input]') as HTMLTextAreaElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    typeDraft(box, "Draft for the room");
    expect(readDraftText(composerDraftKey("local", "room", "r1"))).toBe("Draft for the room");
    expect($('[data-room-id="r1"] [data-room-status-slot="draft"] [data-phosphor-icon="pencil-simple"]')).not.toBeNull();

    // Simulate app close & restart
    unmount();
    clearAllInMemoryDraftAttachments();
    mount(opts);
    const restored = await vi.waitFor(() => {
      const el = $('[data-room-chat="r1"] [data-room-input]') as HTMLTextAreaElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(restored.value).toBe("Draft for the room");

    // Sending clears the draft
    $('[data-room-chat="r1"] [aria-label="Send room message"]')!.click();
    flush();
    await vi.waitFor(() => expect(sent("POST", "/api/rooms/r1/messages")).toHaveLength(1));
    expect(readDraftText(composerDraftKey("local", "room", "r1"))).toBe("");
  });
});
