import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import "../../../apps/desktop-ui/src/index.css";
import { LeashApp, type ShellView } from "../src/app/LeashApp";
import { useHeaderActions } from "../src/components/chrome";
import type { SessionSummary } from "../src/daemon/generated/protocol";
import { MAX_BREADCRUMB_TITLE_CHARS, truncateSessionName } from "../src/features/HeaderBreadcrumb";
import { LeashUi } from "../src/features/LeashUi";
import { TerminalEngineContext } from "../src/features/terminal/engine";
import { FakeWebSocket, fakeConnection, fakePlatform, type FakeDaemonOptions, type FakeRequest } from "./fake-daemon";
import { session, terminal } from "./fixtures";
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

  test("right rail opened by actions floating button displays full session metadata on desktop", async () => {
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

    // Actions floating button opens right rail with Workspace + Metadata
    $('[data-session-drawer-trigger="true"]', chat)!.click();
    flush();
    const drawer = await vi.waitFor(() => {
      const el = $('[data-session-actions-drawer="true"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(drawer.textContent).toContain("View diff");
    expect(drawer.textContent).toContain("Terminal");
    expect(drawer.textContent).toContain("Context window");
    expect(drawer.textContent).toContain("25%");
    expect(drawer.textContent).toContain("/work/my-repo");
    expect(drawer.textContent).toContain("feat/rail");
    expect(drawer.textContent).toContain("Pause session");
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
