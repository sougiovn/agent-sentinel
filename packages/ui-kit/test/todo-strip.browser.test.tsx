import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import "../../../apps/desktop-ui/src/index.css";
import type { SessionSummary, SessionTodos } from "../src/daemon/generated/protocol";
import { LeashUi } from "../src/features/LeashUi";
import { COMPOSER_DRAFTS_STORAGE_KEY, clearAllInMemoryDraftAttachments } from "../src/lib/composer-drafts";
import { FakeWebSocket, fakeConnection, fakePlatform, type FakeDaemonOptions } from "./fake-daemon";
import { session } from "./fixtures";

const wide = window.innerWidth >= 1024;

let container: HTMLDivElement;
let dispose: (() => void) | undefined;

const $ = (selector: string, root: ParentNode = document) => root.querySelector<HTMLElement>(selector);

const TODOS: SessionTodos = {
  items: [
    { title: "Inspect layout", status: "completed" },
    { title: "Stack tasks card behind composer", status: "in_progress" },
    { title: "Verify tests", status: "pending" },
  ],
  total: 3,
  completed: 1,
  current: "Stack tasks card behind composer",
  finished: false,
};

function mount(options: FakeDaemonOptions) {
  const platform = fakePlatform();
  const connection = fakeConnection(platform, options);
  dispose = render(() => <LeashUi platform={platform} connection={connection} />, container);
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

describe("stacked tasks card", () => {
  test("slides up collapsed behind the composer when tasks arrive, expands upward on toggle, and collapses smoothly", async () => {
    const s1: SessionSummary = session("s1", { status: "running" });
    history.replaceState(null, "", "#/session/s1");
    mount({ sessions: [s1] });

    const composer = await vi.waitFor(() => {
      const el = $("[data-composer-surface]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect($("[data-todo-strip]")).toBeNull();

    // Agent emits a todo list -> card mounts and slides up in collapsed state.
    const ws = FakeWebSocket.instances[0]!;
    ws.emit({ type: "session_todos_updated", session_id: "s1", todos: TODOS } as never);
    flush();

    const strip = await vi.waitFor(() => {
      const el = $("[data-todo-strip]");
      expect(el).not.toBeNull();
      return el!;
    });
    await vi.waitFor(() => expect(strip.dataset.state).toBe("open"));

    const expectedOverlap = wide ? 12 : 30;
    await vi.waitFor(
      () => {
        const composerRect = composer.getBoundingClientRect();
        const stripRect = strip.getBoundingClientRect();
        expect(Math.abs(stripRect.bottom - (composerRect.top + expectedOverlap))).toBeLessThanOrEqual(2);
      },
      { timeout: 1000 },
    );

    const composerRect = composer.getBoundingClientRect();
    const collapsedRect = strip.getBoundingClientRect();
    const composerStyle = getComputedStyle(composer);
    const stripStyle = getComputedStyle(strip);
    const stackStyle = getComputedStyle($("[data-todo-stack]")!);

    // Exact same width, top corner radius, and stacked behind the composer.
    expect(Math.abs(collapsedRect.left - composerRect.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(collapsedRect.width - composerRect.width)).toBeLessThanOrEqual(1);
    expect(stripStyle.borderTopLeftRadius).toBe(composerStyle.borderTopLeftRadius);
    expect(stripStyle.borderTopRightRadius).toBe(composerStyle.borderTopRightRadius);
    expect(stripStyle.borderTopLeftRadius).toBe(wide ? "10px" : "28px");
    expect(Number(composerStyle.zIndex)).toBeGreaterThan(Number(stackStyle.zIndex));
    expect($("[data-todo-list]", strip)).toBeNull();

    // Expanding slides the card further up to show the full checklist while staying tucked behind the composer.
    $("[data-todo-toggle]", strip)!.click();
    flush();
    await vi.waitFor(() => expect($("[data-todo-expand]", strip)?.dataset.expanded).toBe("true"));
    await vi.waitFor(
      () => {
        const expandedRect = strip.getBoundingClientRect();
        expect(expandedRect.height).toBeGreaterThan(collapsedRect.height + 30);
        const curComposerRect = composer.getBoundingClientRect();
        expect(Math.abs(expandedRect.bottom - (curComposerRect.top + expectedOverlap))).toBeLessThanOrEqual(2);
      },
      { timeout: 1000 },
    );

    // Collapsing smoothly returns to collapsed state and unmounts the checklist.
    $("[data-todo-toggle]", strip)!.click();
    flush();
    await vi.waitFor(() => expect($("[data-todo-list]", strip)).toBeNull(), { timeout: 1000 });
  });
});
