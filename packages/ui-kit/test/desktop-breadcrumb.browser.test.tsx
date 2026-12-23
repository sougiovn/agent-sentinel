import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import "../../../apps/desktop-ui/src/index.css";
import { LeashApp, type ShellView } from "../src/app/LeashApp";
import { useHeaderActions } from "../src/components/chrome";
import type { RoomSummary, SessionSummary } from "../src/daemon/generated/protocol";
import { MAX_BREADCRUMB_TITLE_CHARS, truncateSessionName } from "../src/features/HeaderBreadcrumb";
import { LeashUi } from "../src/features/LeashUi";
import { TerminalEngineContext } from "../src/features/terminal/engine";
import { FakeWebSocket, fakeConnection, fakePlatform, type FakeDaemonOptions, type FakeRequest } from "./fake-daemon";
import { room, session, terminal } from "./fixtures";
import { fakeEngines } from "./helpers-diff-terminal";

const wide = window.innerWidth >= 1024;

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

function typeInto(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  flush();
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  container = document.createElement("div");
  container.style.height = "100vh";
  document.body.appendChild(container);
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  container.remove();
  vi.unstubAllGlobals();
  history.replaceState(null, "", location.pathname + location.search);
});

test("truncateSessionName caps titles at 250 characters with an ellipsis", () => {
  expect(MAX_BREADCRUMB_TITLE_CHARS).toBe(250);
  const exact = "a".repeat(250);
  expect(truncateSessionName(exact)).toBe(exact);
  const over = "b".repeat(280);
  expect(truncateSessionName(over)).toBe(`${"b".repeat(250)}…`);
});

describe("desktop top-bar breadcrumb & right-rail layout", () => {
  test("shows Session > [agent icon] [name] on wide screens, empty on Home with no sessions, and view root on other pages", async () => {
    if (!wide) return;
    // Empty sessions view ("Home") -> no breadcrumb rendered
    mount({ sessions: [] });
    await vi.waitFor(() => expect($("[data-shell-header]")).not.toBeNull());
    expect($("[data-header-breadcrumb]")).toBeNull();

    // Navigating to another top-level view shows that view's label as breadcrumb root
    $('[data-nav="sidebar"] [data-view="approvals"]')!.click();
    flush();
    await vi.waitFor(() => expect($('[data-header-breadcrumb="approvals"]')?.textContent).toBe("Approvals"));

    $('[data-nav="sidebar"] [data-view="prs"]')!.click();
    flush();
    await vi.waitFor(() => expect($('[data-header-breadcrumb="prs"]')?.textContent).toBe("PRs"));
  });

  test("truncates long session names at 250 chars and with CSS ellipsis on narrower widths", async () => {
    if (!wide) return;
    const longTitle = "Refactor desktop breadcrumb header ".repeat(12).trim();
    expect(longTitle.length).toBeGreaterThan(250);
    const s = session("s-long", { title: longTitle, agent: "agy", cwd: "/work/app" });
    history.replaceState(null, "", "#/session/s-long");
    mount({ sessions: [s] });

    const nameEl = await vi.waitFor(() => {
      const el = $("[data-breadcrumb-session-name]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(nameEl.textContent).toBe(`${longTitle.slice(0, 250)}…`);
    expect(nameEl.getAttribute("title")).toBe(longTitle);
    expect($('[data-header-breadcrumb="session"] [data-agent-icon="agy"]')).not.toBeNull();
    expect($('[data-header-breadcrumb="session"] [data-breadcrumb-root="sessions"]')?.textContent).toBe("Session");

    // CSS truncation keeps the ellipsis menu button and right-side header buttons inside the header.
    const header = $("[data-shell-header]")!;
    const menuBtn = $("[data-breadcrumb-menu-trigger]")!;
    expect(getComputedStyle(nameEl).textOverflow).toBe("ellipsis");
    expect(getComputedStyle(nameEl).overflow).toBe("hidden");
    expect(menuBtn.getBoundingClientRect().right).toBeLessThanOrEqual(header.getBoundingClientRect().right);
  });

  test("ellipsis menu Edit and double-click transform the title into a focused, fully selected input", async () => {
    if (!wide) return;
    const sessions: SessionSummary[] = [
      session("s-edit", { title: "Original Title", agent: "claude", cwd: "/work/app" }),
    ];
    history.replaceState(null, "", "#/session/s-edit");
    mount({
      sessions,
      handle: (req) => {
        if (req.method === "PATCH" && req.path === "/api/sessions/s-edit") {
          const { title } = req.body as { title: string };
          sessions[0] = { ...sessions[0]!, title, title_source: "explicit" };
          return sessions[0];
        }
        return undefined;
      },
    });

    const trigger = await vi.waitFor(() => {
      const el = $("[data-breadcrumb-menu-trigger]");
      expect(el).not.toBeNull();
      return el!;
    });

    // 1. Open ellipsis menu -> click Edit -> input focused and whole text selected
    trigger.click();
    flush();
    const editItem = await vi.waitFor(() => {
      const el = $("[data-breadcrumb-menu-edit]");
      expect(el).not.toBeNull();
      return el!;
    });
    editItem.click();
    flush();

    const input = await vi.waitFor(() => {
      const el = $("[data-breadcrumb-title-input]") as HTMLInputElement | null;
      expect(el).not.toBeNull();
      expect(document.activeElement).toBe(el);
      expect(el!.selectionStart).toBe(0);
      expect(el!.selectionEnd).toBe("Original Title".length);
      return el!;
    });
    const style = getComputedStyle(input);
    expect(style.borderTopWidth).toBe("0px");
    expect(style.backgroundColor).toBe("rgba(0, 0, 0, 0)");

    typeInto(input, "Renamed via Menu");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    flush();

    await vi.waitFor(() => expect(sent("PATCH", "/api/sessions/s-edit")).toHaveLength(1));
    expect(sent("PATCH", "/api/sessions/s-edit")[0]!.body).toEqual({ title: "Renamed via Menu" });
    await vi.waitFor(() => expect($("[data-breadcrumb-session-name]")?.textContent).toBe("Renamed via Menu"));

    // 2. Double-click session name -> same focus & select-all, Escape cancels without PATCH
    $("[data-breadcrumb-session-name]")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    flush();

    const input2 = await vi.waitFor(() => {
      const el = $("[data-breadcrumb-title-input]") as HTMLInputElement | null;
      expect(el).not.toBeNull();
      expect(document.activeElement).toBe(el);
      expect(el!.selectionStart).toBe(0);
      expect(el!.selectionEnd).toBe("Renamed via Menu".length);
      return el!;
    });
    typeInto(input2, "Discarded Draft");
    input2.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    flush();

    await vi.waitFor(() => expect($("[data-breadcrumb-session-name]")?.textContent).toBe("Renamed via Menu"));
    expect(sent("PATCH", "/api/sessions/s-edit")).toHaveLength(1);
  });

  test("room breadcrumb shows Session > [room icon] [name] and renames/removes like a session", async () => {
    if (!wide) return;
    let current: RoomSummary = room("r-edit", { title: "Original Room", cwd: "/work/room" });
    history.replaceState(null, "", "#/room/r-edit");
    mount({
      handle: (req) => {
        if (req.method === "GET" && req.path === "/api/rooms") return [current];
        if (req.method === "GET" && req.path === "/api/rooms/r-edit") {
          return { room: current, messages: [], approvals: [], elicitations: [] };
        }
        if (req.method === "PATCH" && req.path === "/api/rooms/r-edit") {
          const { title } = req.body as { title: string };
          current = { ...current, title };
          return current;
        }
        if (req.method === "DELETE" && req.path === "/api/rooms/r-edit") return { deleted: true };
        return undefined;
      },
    });

    const nameEl = await vi.waitFor(() => {
      const el = $('[data-header-breadcrumb="room"] [data-breadcrumb-room-name]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(nameEl.textContent).toBe("Original Room");
    expect($('[data-header-breadcrumb="room"] [data-phosphor-icon="chats-circle"]')).not.toBeNull();
    expect($('[data-header-breadcrumb="room"] [data-breadcrumb-root="sessions"]')?.textContent).toBe("Session");

    // Ellipsis menu -> Edit -> focused, fully selected inline input.
    $('[data-header-breadcrumb="room"] [data-breadcrumb-menu-trigger]')!.click();
    flush();
    const editItem = await vi.waitFor(() => {
      const el = $("[data-breadcrumb-menu-edit]");
      expect(el).not.toBeNull();
      return el!;
    });
    editItem.click();
    flush();
    const input = await vi.waitFor(() => {
      const el = $("[data-breadcrumb-title-input]") as HTMLInputElement | null;
      expect(el).not.toBeNull();
      expect(document.activeElement).toBe(el);
      expect(el!.selectionStart).toBe(0);
      expect(el!.selectionEnd).toBe("Original Room".length);
      return el!;
    });
    expect(input.getAttribute("aria-label")).toBe("Room name");
    typeInto(input, "Renamed Room");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    flush();

    await vi.waitFor(() => expect(sent("PATCH", "/api/rooms/r-edit")).toHaveLength(1));
    expect(sent("PATCH", "/api/rooms/r-edit")[0]!.body).toEqual({ title: "Renamed Room" });
    await vi.waitFor(() => expect($("[data-breadcrumb-room-name]")?.textContent).toBe("Renamed Room"));

    // Double-click also opens the inline input; Escape cancels without another PATCH.
    $("[data-breadcrumb-room-name]")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    flush();
    const input2 = await vi.waitFor(() => {
      const el = $("[data-breadcrumb-title-input]") as HTMLInputElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    typeInto(input2, "Discarded Draft");
    input2.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    flush();
    await vi.waitFor(() => expect($("[data-breadcrumb-room-name]")?.textContent).toBe("Renamed Room"));
    expect(sent("PATCH", "/api/rooms/r-edit")).toHaveLength(1);

    // Ellipsis menu -> Remove opens the room delete confirmation.
    $('[data-header-breadcrumb="room"] [data-breadcrumb-menu-trigger]')!.click();
    flush();
    const removeItem = await vi.waitFor(() => {
      const el = $("[data-breadcrumb-menu-remove]");
      expect(el).not.toBeNull();
      return el!;
    });
    removeItem.click();
    flush();
    const modal = await vi.waitFor(() => {
      const el = $('[data-delete-room="r-edit"]');
      expect(el).not.toBeNull();
      return el!;
    });
    [...modal.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Delete room")!.click();
    flush();
    await vi.waitFor(() => expect(sent("DELETE", "/api/rooms/r-edit")).toHaveLength(1));
  });

  test("ellipsis menu Remove confirms deletion and only shows worktree opt-in when a worktree exists", async () => {
    if (!wide) return;
    const noWt = session("s-nowt", { title: "No Worktree", agent: "codex", cwd: "/work/app", worktree_path: null });
    const withWt = session("s-wt", {
      title: "With Worktree",
      agent: "claude",
      cwd: "/work/app",
      worktree_path: "/tmp/wt-adhoc",
      worktree_branch: "feat/adhoc",
    });
    history.replaceState(null, "", "#/session/s-nowt");
    mount({ sessions: [noWt, withWt] });

    // Session without worktree: confirmation modal has NO checkbox
    const openRemove = async () => {
      const trigger = await vi.waitFor(() => {
        const el = $("[data-breadcrumb-menu-trigger]");
        expect(el).not.toBeNull();
        return el!;
      });
      trigger.click();
      flush();
      const removeItem = await vi.waitFor(() => {
        const el = $("[data-breadcrumb-menu-remove]");
        expect(el).not.toBeNull();
        return el!;
      });
      removeItem.click();
      flush();
    };

    await openRemove();
    const modalNoWt = await vi.waitFor(() => {
      const el = $('[data-delete-session="s-nowt"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(modalNoWt.querySelector('input[type="checkbox"]')).toBeNull();
    // Cancel
    [...modalNoWt.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Cancel")!.click();
    flush();
    await vi.waitFor(() => expect($('[data-delete-session="s-nowt"]')).toBeNull());

    // Switch to session with worktree: opt-in checkbox IS shown and triggers cleanup when checked
    $('[data-session-id="s-wt"] button')!.click();
    flush();
    await vi.waitFor(() => expect($("[data-breadcrumb-session-name]")?.textContent).toBe("With Worktree"));

    await openRemove();
    const modalWt = await vi.waitFor(() => {
      const el = $('[data-delete-session="s-wt"]');
      expect(el).not.toBeNull();
      return el!;
    });
    const checkbox = modalWt.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox).not.toBeNull();
    expect(checkbox.checked).toBe(false);
    expect(modalWt.textContent).toContain("feat/adhoc");

    checkbox.click();
    flush();
    expect(checkbox.checked).toBe(true);

    [...modalWt.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Delete session")!.click();
    flush();

    await vi.waitFor(() => expect(sent("POST", "/api/sessions/s-wt/cleanup-worktree")).toHaveLength(1));
    await vi.waitFor(() => expect(sent("DELETE", "/api/sessions/s-wt")).toHaveLength(1));
  });

  test("topbar actions button opens inline actions rail with full session metadata on desktop", async () => {
    if (!wide) return;
    const s = session("s-meta", {
      title: "Metadata Session",
      agent: "claude",
      cwd: "/work/my-repo",
      worktree_path: "/tmp/wt-1",
      worktree_branch: "feat/rail",
      usage: {
        context_used: 50_000,
        context_size: 200_000,
        input_tokens: 12_000,
        output_tokens: 3_000,
        total_tokens: 15_000,
      },
    });
    history.replaceState(null, "", "#/session/s-meta");
    mount({ sessions: [s] });

    const chat = await vi.waitFor(() => {
      const el = $('[data-session-chat="s-meta"]');
      expect(el).not.toBeNull();
      return el!;
    });

    // No top title pill, no floating Chat/Diff/Term pill, no context % in composer
    expect($("[data-session-title-trigger]", chat)).toBeNull();
    expect($("[data-segment-tab]", chat)).toBeNull();
    expect($("[data-composer-context]", chat)).toBeNull();
    // Desktop moves the actions trigger to the right side of the topbar, with a
    // muted context ring + token count + percentage beside it.
    expect($('[data-session-drawer-trigger="true"]', chat)).toBeNull();
    const trigger = await vi.waitFor(() => {
      const el = $('[data-shell-header-actions] [data-chat-actions-trigger]');
      expect(el).not.toBeNull();
      return el!;
    });
    const context = $("[data-shell-header-actions] [data-chat-context]")!;
    expect(context.textContent?.trim()).toBe("25%");
    expect(context.className).toContain("text-muted-foreground");
    expect(trigger.closest("[data-shell-header-actions]")).not.toBeNull();
    expect(trigger.className).toContain("h-9");
    expect(trigger.className).toContain("w-9");
    expect(trigger.className).toContain("bg-transparent");
    expect(trigger.className).not.toContain("bg-secondary");
    expect(trigger.className).not.toContain("border-border");
    const actionsIcon = trigger.querySelector("svg")!;
    expect(actionsIcon.getAttribute("class")).toContain("h-9");
    expect(actionsIcon.getAttribute("class")).toContain("w-9");
    expect(context.className).toContain("h-9");
    expect(context.className).toContain("rounded-lg");
    expect(context.className).toContain("text-sm");
    expect(context.querySelector("svg")?.getAttribute("class")).toContain("h-5 w-5");
    expect(context.className).toContain("bg-transparent");
    expect(context.className).not.toContain("hover:bg-accent");
    expect(context.className).not.toContain("data-[open]:bg-accent");
    expect(context.getAttribute("title")).toBeNull();

    // Clicking the context ring opens an anchored popover (not a centered dialog).
    context.click();
    flush();
    const contextPopover = await vi.waitFor(() => {
      const el = $("[data-context-usage-popover]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect($('[data-overlay="dialog"]')).toBeNull();
    const triggerRect = context.getBoundingClientRect();
    const popoverRect = contextPopover.getBoundingClientRect();
    expect(popoverRect.top).toBeGreaterThanOrEqual(triggerRect.bottom);
    expect(Math.abs(popoverRect.right - triggerRect.right)).toBeLessThanOrEqual(2);
    expect(contextPopover.querySelector("h2")).toBeNull();
    expect(contextPopover.textContent).not.toContain("Context usage");
    expect(contextPopover.textContent).toContain("50.0k / 200k tokens");
    expect(contextPopover.textContent).toContain("Input");
    expect(contextPopover.textContent).toContain("12.0k");
    expect(contextPopover.textContent).toContain("Cache read");
    expect(contextPopover.textContent).toContain("Reasoning");
    context.click();
    flush();
    await vi.waitFor(() => expect($("[data-context-usage-popover]")).toBeNull());

    // Toggling opens an inline side panel inside the chat (not an overlay dialog).
    trigger.click();
    flush();
    const panel = await vi.waitFor(() => {
      const el = $("[data-chat-actions-panel]", chat);
      expect(el).not.toBeNull();
      return el!;
    });
    expect($('[role="dialog"]')).toBeNull();
    const main = $("[data-chat-main]", chat)!;
    expect(panel.getBoundingClientRect().left).toBeGreaterThanOrEqual(main.getBoundingClientRect().right - 2);
    // Matching the left rail animation: width eases while the content slides and fades.
    expect(panel.className).toContain("transition-[width]");
    expect(panel.className).toContain("duration-300");
    const slide = $("[data-chat-actions-slide]", panel)!;
    expect(slide.className).toContain("transition-[opacity,transform]");
    expect(slide.className).toContain("opacity-100");
    expect(slide.className).toContain("translate-x-0");
    expect(panel.textContent).toContain("View diff");
    expect(panel.textContent).toContain("Terminal");
    expect($("[data-session-metadata-sheet='true']", panel)?.textContent).toContain("Context window");
    expect(panel.textContent).toContain("25%");
    expect(panel.textContent).toContain("/work/my-repo");
    expect(panel.textContent).toContain("feat/rail");
    expect(panel.textContent).toContain("Pause session");
    const panelClose = $("[data-chat-actions-close]", panel)!;
    expect(panelClose.className).toContain("h-9");
    expect(panelClose.className).toContain("w-9");
    expect(panelClose.className).toContain("bg-transparent");
    expect(panelClose.className).not.toContain("bg-secondary");
    expect(panelClose.className).not.toContain("hover:bg-accent");
    expect(panelClose.className).toContain("hover:text-foreground");

    // Escape closes the open actions rail even when focus is in the chat composer.
    const composer = $("textarea", chat)!;
    composer.focus();
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    await vi.waitFor(() => expect($("[data-chat-actions-panel]", chat)).toBeNull());
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    trigger.click();
    flush();
    await vi.waitFor(() => expect($("[data-chat-actions-panel]", chat)).not.toBeNull());

    // Closing from the panel header and reopening works; the topbar button reflects state.
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    $("[data-chat-actions-close]", panel)!.click();
    flush();
    await vi.waitFor(() => expect($("[data-chat-actions-panel]", chat)).toBeNull());
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    const closedRail = $("[data-chat-actions-rail]", chat)!;
    expect(closedRail.getAttribute("data-open")).toBe("false");
    expect(closedRail.style.width).toBe("0px");
    const closedSlide = $("[data-chat-actions-slide]", closedRail)!;
    expect(closedSlide.className).toContain("opacity-0");
    expect(closedSlide.className).toContain("translate-x-3");
    trigger.click();
    flush();
    await vi.waitFor(() => expect($("[data-chat-actions-panel]", chat)).not.toBeNull());
  });

  test("desktop actions rail resizes like the project node panel and persists its width", async () => {
    if (!wide) return;
    localStorage.removeItem("leash_chat_actions_panel_width");
    const s = session("s-resize", { title: "Resize Me", agent: "claude", cwd: "/work/app" });
    history.replaceState(null, "", "#/session/s-resize");
    mount({ sessions: [s] });
    const chat = await vi.waitFor(() => {
      const el = $('[data-session-chat="s-resize"]');
      expect(el).not.toBeNull();
      return el!;
    });
    $("[data-chat-actions-trigger]")!.click();
    flush();
    const panel = await vi.waitFor(() => {
      const el = $("[data-chat-actions-panel]", chat);
      expect(el).not.toBeNull();
      return el!;
    });
    const handle = $("[data-chat-actions-resize]", panel)!;
    const startWidth = parseFloat(panel.style.width);
    expect(startWidth).toBeGreaterThan(0);

    const drag = (dx: number) => {
      handle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, clientX: 500 }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: 500 + dx }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, clientX: 500 + dx }));
      flush();
    };
    drag(-60);
    const widened = parseFloat(panel.style.width);
    expect(widened).toBeGreaterThan(startWidth);
    expect(Number(localStorage.getItem("leash_chat_actions_panel_width"))).toBe(widened);

    handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    flush();
    expect(parseFloat(panel.style.width)).toBe(startWidth);
    expect(localStorage.getItem("leash_chat_actions_panel_width")).toBeNull();

    handle.focus();
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    flush();
    expect(parseFloat(panel.style.width)).toBeGreaterThan(startWidth);
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    await vi.waitFor(() => expect($("[data-chat-actions-panel]", chat)).toBeNull());
  });

  test("deleting the open session from the session list overlays the full window and returns cleanly to empty state", async () => {
    if (!wide) return;
    const sessions: SessionSummary[] = [
      session("s-only", { title: "Only Session", agent: "opencode", cwd: "/work/app" }),
    ];
    history.replaceState(null, "", "#/session/s-only");
    mount({
      sessions,
      handle: (req) => {
        if (req.method === "DELETE" && req.path === "/api/sessions/s-only") {
          sessions.length = 0;
          return { ok: true };
        }
        return undefined;
      },
    });

    await vi.waitFor(() => expect($('[data-session-chat="s-only"]')).not.toBeNull());
    const row = await vi.waitFor(() => {
      const el = $('[data-session-id="s-only"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect($('[data-session-id="s-only"] [aria-label^="Delete session"]')).toBeNull();
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 30, clientY: 30 }));
    flush();
    const removeItem = await vi.waitFor(() => {
      const el = $('[data-context-menu] [data-context-remove]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(removeItem.textContent).toContain("Remove");
    expect($('[data-phosphor-icon="trash"]', removeItem)).not.toBeNull();
    removeItem.click();
    flush();

    const dialog = await vi.waitFor(() => {
      const el = $('[data-overlay="dialog"]');
      expect(el).not.toBeNull();
      return el!;
    });
    // Dialog is portaled to body and centered across the full window, not trapped in the left list rail.
    const rect = dialog.getBoundingClientRect();
    const center = (rect.left + rect.right) / 2;
    expect(Math.abs(center - window.innerWidth / 2)).toBeLessThan(20);

    // Confirm deletion -> session is gone (not in Done), detail returns to empty state, breadcrumb is empty.
    [...dialog.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Delete session")!.click();
    flush();

    await vi.waitFor(() => expect(sent("DELETE", "/api/sessions/s-only")).toHaveLength(1));
    await vi.waitFor(() => expect($('[data-session-chat="s-only"]')).toBeNull());
    expect($('[data-session-id="s-only"]')).toBeNull();
    expect($('[data-session-group="done"]')).toBeNull();
    expect($("[data-header-breadcrumb]")).toBeNull();
    expect($("[data-split-detail]")?.textContent).toContain("+ New agent session");
  });

  test("shows Terminals breadcrumb with selected terminal title and keeps global topbar right-side contextual", async () => {
    if (!wide) return;
    const t = terminal("t-desk", { title: "zsh · dev", cwd: "/work/app" });
    requests = [];
    const platform = fakePlatform();
    const connection = fakeConnection(platform, {
      requests,
      sessions: [],
      handle: (req) => {
        if (req.method === "GET" && req.path === "/api/terminals") return [t];
        return undefined;
      },
    });
    const { factory } = fakeEngines();
    dispose = render(
      () => (
        <TerminalEngineContext value={factory}>
          <LeashUi platform={platform} connection={connection} />
        </TerminalEngineContext>
      ),
      container,
    );

    await vi.waitFor(() => expect($("[data-shell-header]")).not.toBeNull());
    expect($("[data-shell-header-actions]")?.children.length).toBe(0);

    $('[data-nav="sidebar"] [data-view="terminals"]')!.click();
    flush();

    await vi.waitFor(() => {
      expect($('[data-header-breadcrumb="terminal"]')).not.toBeNull();
      expect($("[data-breadcrumb-terminal-name]")?.textContent).toBe("zsh · dev");
    });
  });

  test("useHeaderActions renders contextual topbar controls for the active view and clears them on view change", async () => {
    if (!wide) return;
    function FirstView() {
      useHeaderActions(() => <button type="button" data-contextual-action="first">First Action</button>);
      return <div data-testid="first-view">First</div>;
    }
    function SecondView() {
      return <div data-testid="second-view">Second</div>;
    }
    const views: ShellView[] = [
      { id: "first", label: "First", icon: "1", render: () => <FirstView /> },
      { id: "second", label: "Second", icon: "2", render: () => <SecondView /> },
    ];
    const platform = fakePlatform();
    const connection = fakeConnection(platform, {});
    dispose = render(
      () => <LeashApp platform={platform} connection={connection} views={views} headerLeft={<span>Title</span>} />,
      container,
    );

    await vi.waitFor(() => expect($('[data-contextual-action="first"]')).not.toBeNull());
    $('[data-nav="sidebar"] [data-view="second"]')!.click();
    flush();
    await vi.waitFor(() => expect($('[data-testid="second-view"]')).not.toBeNull());
    expect($('[data-contextual-action="first"]')).toBeNull();
  });
});
