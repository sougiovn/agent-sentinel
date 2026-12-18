import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import "../../../apps/desktop-ui/src/index.css";
import type { AgentCommandInfo, SessionSummary } from "../src/daemon/generated/protocol";
import { LeashUi } from "../src/features/LeashUi";
import { COMPOSER_DRAFTS_STORAGE_KEY, clearAllInMemoryDraftAttachments } from "../src/lib/composer-drafts";
import { FakeWebSocket, fakeConnection, fakePlatform, type FakeDaemonOptions, type FakeRequest } from "./fake-daemon";
import { session } from "./fixtures";

let container: HTMLDivElement;
let dispose: (() => void) | undefined;
let requests: FakeRequest[];

const $ = (selector: string, root: ParentNode = document) => root.querySelector<HTMLElement>(selector);

function makeCommands(count: number): AgentCommandInfo[] {
  return Array.from({ length: count }, (_, i) => {
    const n = String(i + 1).padStart(2, "0");
    return {
      name: `cmd-${n}`,
      description: `Run command number ${n}`,
      kind: i % 2 === 0 ? "skill" : undefined,
    };
  });
}

function mount(options: FakeDaemonOptions) {
  requests = [];
  const platform = fakePlatform();
  const connection = fakeConnection(platform, { requests, ...options });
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
  document.documentElement.classList.remove("dark");
  delete document.documentElement.dataset.theme;
  history.replaceState(null, "", location.pathname + location.search);
});

describe("slash command overlay keyboard navigation and contrast", () => {
  test("prevents textarea arrow caret movement, wraps and scrolls options into view, and restores arrows after Escape", async () => {
    const commands = makeCommands(24);
    const s: SessionSummary = {
      ...session("s1", { status: "idle" }),
      available_commands: commands,
    };
    history.replaceState(null, "", "#/session/s1");
    mount({ sessions: [s] });

    const box = await vi.waitFor(() => {
      const el = $("[data-prompt-input]") as HTMLTextAreaElement | null;
      expect(el).not.toBeNull();
      return el!;
    });

    box.focus();
    await userEvent.keyboard("first line{Shift>}{Enter}{/Shift}/");

    const menu = await vi.waitFor(() => {
      const el = $("[data-slash-commands]");
      expect(el).not.toBeNull();
      return el!;
    });
    const listbox = $("#slash-command-menu", menu)!;
    expect(listbox.scrollHeight).toBeGreaterThan(listbox.clientHeight);
    expect(box.getAttribute("aria-activedescendant")).toBe("slash-command-0");
    expect($('[data-slash-command="cmd-01"]', menu)?.getAttribute("aria-selected")).toBe("true");

    const endPos = box.value.length;

    // ArrowUp wraps to the last item, keeps caret at the end of line 2, and scrolls the list down.
    await userEvent.keyboard("{ArrowUp}");
    await vi.waitFor(() => {
      expect(box.getAttribute("aria-activedescendant")).toBe("slash-command-23");
      expect($('[data-slash-command="cmd-24"]', menu)?.getAttribute("aria-selected")).toBe("true");
    });
    expect(box.selectionStart).toBe(endPos);
    expect(box.selectionEnd).toBe(endPos);
    await vi.waitFor(() => {
      expect(listbox.scrollTop).toBeGreaterThan(0);
      const activeEl = $("#slash-command-23", listbox)!;
      const listRect = listbox.getBoundingClientRect();
      const itemRect = activeEl.getBoundingClientRect();
      expect(itemRect.top).toBeGreaterThanOrEqual(listRect.top - 1);
      expect(itemRect.bottom).toBeLessThanOrEqual(listRect.bottom + 1);
    });

    // ArrowDown wraps back to the first item and scrolls back to the top.
    await userEvent.keyboard("{ArrowDown}");
    await vi.waitFor(() => {
      expect(box.getAttribute("aria-activedescendant")).toBe("slash-command-0");
      expect(listbox.scrollTop).toBe(0);
    });
    expect(box.selectionStart).toBe(endPos);

    // Stepping down past the visible fold keeps the active option scrolled into view.
    for (let i = 0; i < 12; i++) {
      await userEvent.keyboard("{ArrowDown}");
    }
    await vi.waitFor(() => {
      expect(box.getAttribute("aria-activedescendant")).toBe("slash-command-12");
      expect($('[data-slash-command="cmd-13"]', menu)?.getAttribute("aria-selected")).toBe("true");
      const activeEl = $("#slash-command-12", listbox)!;
      const listRect = listbox.getBoundingClientRect();
      const itemRect = activeEl.getBoundingClientRect();
      expect(itemRect.top).toBeGreaterThanOrEqual(listRect.top - 1);
      expect(itemRect.bottom).toBeLessThanOrEqual(listRect.bottom + 1);
    });
    expect(box.selectionStart).toBe(endPos);

    // Stationary mousemove (same coords) doesn't hijack keyboard selection; moving the pointer does.
    const item2 = $("#slash-command-2", listbox)!;
    item2.dispatchEvent(new MouseEvent("mousemove", { clientX: 20, clientY: 20, bubbles: true }));
    flush();
    expect(box.getAttribute("aria-activedescendant")).toBe("slash-command-2");
    await userEvent.keyboard("{ArrowDown}");
    await vi.waitFor(() => expect(box.getAttribute("aria-activedescendant")).toBe("slash-command-3"));
    item2.dispatchEvent(new MouseEvent("mousemove", { clientX: 20, clientY: 20, bubbles: true }));
    flush();
    expect(box.getAttribute("aria-activedescendant")).toBe("slash-command-3");

    // Enter inserts the selected command without sending a prompt.
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(box.value).toBe("/cmd-04 first line\n"));
    expect($("[data-slash-commands]")).toBeNull();
    expect(requests.filter((r) => r.method === "POST" && r.path.endsWith("/prompt"))).toHaveLength(0);

    // Reopen on line 2, dismiss with Escape, then verify ArrowUp moves caret up to line 1.
    box.value = "first line\n/";
    box.setSelectionRange(box.value.length, box.value.length);
    box.dispatchEvent(new InputEvent("input", { bubbles: true }));
    flush();
    await vi.waitFor(() => expect($("[data-slash-commands]")).not.toBeNull());

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect($("[data-slash-commands]")).toBeNull());

    await userEvent.keyboard("{ArrowUp}");
    await vi.waitFor(() => expect(box.selectionStart).toBeLessThan("first line\n".length));
  });

  test("active command option contrasts visibly with the popover background in dark and light themes", async () => {
    const s: SessionSummary = {
      ...session("s1", { status: "idle" }),
      available_commands: makeCommands(4),
    };
    history.replaceState(null, "", "#/session/s1");
    mount({ sessions: [s] });

    const box = await vi.waitFor(() => {
      const el = $("[data-prompt-input]") as HTMLTextAreaElement | null;
      expect(el).not.toBeNull();
      return el!;
    });

    box.focus();
    box.value = "/";
    box.setSelectionRange(1, 1);
    box.dispatchEvent(new InputEvent("input", { bubbles: true }));
    flush();

    const menu = await vi.waitFor(() => {
      const el = $("[data-slash-commands]");
      expect(el).not.toBeNull();
      return el!;
    });

    for (const theme of ["black-and-tan", "sable"] as const) {
      document.documentElement.dataset.theme = theme;
      document.documentElement.classList.toggle("dark", theme === "black-and-tan");
      const popoverBg = getComputedStyle(menu).backgroundColor;
      const activeBg = getComputedStyle($("#slash-command-0", menu)!).backgroundColor;
      const inactiveBg = getComputedStyle($("#slash-command-1", menu)!).backgroundColor;
      expect(activeBg).not.toBe("rgba(0, 0, 0, 0)");
      expect(activeBg).not.toBe(popoverBg);
      expect(activeBg).not.toBe(inactiveBg);
    }
  });

  test("stacks behind the composer with matching width, radius, tucked overlap, and slide-up animation", async () => {
    const wide = window.innerWidth >= 1024;
    const s: SessionSummary = {
      ...session("s1", { status: "idle" }),
      available_commands: makeCommands(6),
    };
    history.replaceState(null, "", "#/session/s1");
    mount({ sessions: [s] });

    const box = await vi.waitFor(() => {
      const el = $("[data-prompt-input]") as HTMLTextAreaElement | null;
      expect(el).not.toBeNull();
      return el!;
    });

    box.focus();
    await userEvent.keyboard("/");

    const stack = await vi.waitFor(() => {
      const el = $("[data-slash-commands-stack]");
      expect(el).not.toBeNull();
      return el!;
    });
    const menu = $("[data-slash-commands]", stack)!;
    const listbox = $("#slash-command-menu", menu)!;
    const composer = $("[data-composer-surface]")!;

    // Smooth slide-up transition from below the composer.
    expect(getComputedStyle(menu).transitionProperty).toContain("transform");
    await vi.waitFor(() => expect(menu.dataset.state).toBe("open"));

    // Wait for the 320ms slide-up transition to settle so bounding rects reflect resting position.
    await vi.waitFor(
      () => {
        const composerRect = composer.getBoundingClientRect();
        const menuRect = menu.getBoundingClientRect();
        const expectedOverlap = wide ? 12 : 30;
        expect(Math.abs(menuRect.bottom - (composerRect.top + expectedOverlap))).toBeLessThanOrEqual(2);
      },
      { timeout: 1000 },
    );

    const composerRect = composer.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const listboxRect = listbox.getBoundingClientRect();
    const composerStyle = getComputedStyle(composer);
    const menuStyle = getComputedStyle(menu);
    const stackStyle = getComputedStyle(stack);

    // Same horizontal dimensions and top corner radius as the composer.
    expect(Math.abs(menuRect.left - composerRect.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(menuRect.width - composerRect.width)).toBeLessThanOrEqual(1);
    expect(menuStyle.borderTopLeftRadius).toBe(composerStyle.borderTopLeftRadius);
    expect(menuStyle.borderTopRightRadius).toBe(composerStyle.borderTopRightRadius);
    expect(menuStyle.borderTopLeftRadius).toBe(wide ? "10px" : "28px");

    // Stacked behind the composer in z-order, tucked beneath its top edge without covering list items.
    expect(Number(composerStyle.zIndex)).toBeGreaterThan(Number(stackStyle.zIndex));
    expect(menuRect.bottom).toBeGreaterThan(composerRect.top);
    expect(menuRect.bottom).toBeLessThan(composerRect.bottom);
    expect(listboxRect.bottom).toBeLessThanOrEqual(composerRect.top + 1);

    // Closing transitions smoothly back down behind the composer before unmounting.
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    flush();
    expect($("[data-slash-commands]")).toBeNull();
    const closing = $("[data-slash-commands-closing]");
    expect(closing).not.toBeNull();
    expect(closing?.dataset.state).toBe("closed");
    await vi.waitFor(() => expect($("[data-slash-commands-stack]")).toBeNull(), { timeout: 1000 });
  });
});
