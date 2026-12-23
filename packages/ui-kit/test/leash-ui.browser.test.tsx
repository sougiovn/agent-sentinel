import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { createDaemonConnection } from "../src/daemon/connection";
import type { BotProfile, RoomDetail, RoomSummary, SessionSummary, TerminalSummary } from "../src/daemon/generated/protocol";
import {
  LIST_RAIL_MIN_WIDTH,
  LIST_RAIL_STORAGE_KEY,
  LIST_RAIL_WIDTH_STORAGE_KEY,
  SIDEBAR_STORAGE_KEY,
} from "../src/components/chrome";
import { LeashUi } from "../src/features/LeashUi";
import { TerminalEngineContext } from "../src/features/terminal/engine";
import { FakeWebSocket, fakePlatform } from "./fake-daemon";
import { room, session, terminal } from "./fixtures";
import { fakeEngines, file, fileDetail, summary } from "./helpers-diff-terminal";
import { prEntry, repoEntry, routineEntry, workFetch, worktree, type WorkRequest } from "./helpers-work";

// The whole app as both apps mount it, against one fake daemon. Runs once per viewport.
const wide = () => window.innerWidth >= 1024;

const SESSIONS: SessionSummary[] = [
  session("s1", { title: "Alpha", cwd: "/work/alpha", agent: "claude", status: "idle", updated_at_ms: 2 }),
];
const ROOM = room("r1", { title: "Auth room", cwd: "/work/auth", max_bot_hops: 6, updated_at_ms: 1 });
const BOTS: BotProfile[] = [{ id: "b1", slug: "architect", name: "Architect", avatar: "🏗️", color: "sky", agent: "claude" } as BotProfile];
const DIFF_FILE = file("src/a.ts");

const $ = (selector: string, root: ParentNode = document) => root.querySelector<HTMLElement>(selector);

function tap(el: Element | null) {
  if (!el) throw new Error("nothing to tap");
  (el as HTMLElement).click();
  flush();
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

async function swipeRowOpen(row: HTMLElement): Promise<HTMLElement> {
  dispatchTouch(row, "touchstart", 300, 120);
  dispatchTouch(row, "touchmove", 200, 121);
  dispatchTouch(row, "touchend", 200, 121);
  const wrapper = row.closest<HTMLElement>("[data-swipe-row]")!;
  await vi.waitFor(() => expect(wrapper.dataset.swipeOpen).toBe("true"));
  return wrapper;
}

async function find(selector: string): Promise<HTMLElement> {
  return vi.waitFor(() => {
    const el = $(selector);
    expect(el, selector).not.toBeNull();
    return el!;
  });
}

let container: HTMLDivElement;
let dispose: (() => void) | undefined;
let requests: WorkRequest[];
let terminals: TerminalSummary[];

function mount(roomSummary: RoomSummary = ROOM) {
  requests = [];
  terminals = [];
  const platform = fakePlatform();
  const fetch = workFetch(
    {
      sessions: SESSIONS,
      prs: [prEntry("acme/api#7", { session_id: "s1" })],
      routines: [routineEntry("nightly")],
      repoView: { roots: ["/work"], repos: [repoEntry("/work/alpha", [worktree("/work/alpha", { main: true })])] },
      handle: (req) => {
        const key = `${req.method} ${req.path}`;
        switch (key) {
          case "GET /api/rooms":
            return [roomSummary];
          case "GET /api/rooms/r1":
            return { room: roomSummary, messages: [], approvals: [], elicitations: [], artifacts: [] } satisfies RoomDetail;
          case "GET /api/bots":
            return BOTS;
          case "GET /api/terminals":
            return terminals;
          case "POST /api/terminals": {
            const t = terminal(`t${terminals.length + 1}`, { cwd: "/work/alpha", title: "zsh" });
            terminals = [...terminals, t];
            return t;
          }
          case "GET /api/sessions/s1/diff":
            return summary([DIFF_FILE], { cwd: "/work/alpha" });
          case "GET /api/sessions/s1/diff/file":
            return fileDetail(DIFF_FILE);
          case "GET /api/agents/diagnostics":
          case "GET /api/multiplexers":
            return [];
        }
        return undefined;
      },
    },
    requests,
  );
  const connection = createDaemonConnection({ ...platform, fetch });
  const { factory } = fakeEngines();
  dispose = render(
    () => (
      <TerminalEngineContext value={factory}>
        <LeashUi platform={platform} connection={connection} />
      </TerminalEngineContext>
    ),
    container,
  );
}

/** Through the sidebar on wide screens; the bottom tabs, or "More", on narrow ones. */
async function go(viewId: string) {
  if (wide()) {
    if (viewId === "settings") {
      tap(await find('[data-nav="sidebar"] [data-settings-trigger]'));
      return;
    }
    tap(await find(`[data-nav="sidebar"] [data-view="${viewId}"]`));
    return;
  }
  const tabs = await find('[data-nav="tabs"]');
  const tab = $(`[data-view="${viewId}"]`, tabs);
  if (tab) {
    tap(tab);
    return;
  }
  tap(await find('[data-nav="tabs"] [data-view="more"]'));
  tap(await find(`[role="dialog"] [data-view="${viewId}"]`));
}

const MAIN_VIEW_MARKERS: Array<[string, string]> = [
  ["sessions", '[data-session-id="s1"]'],
  ["projects", '[data-view-root="projects"]'],
  ["approvals", '[data-view-root="approvals"]'],
  ["prs", '[data-view-root="prs"]'],
  ["routines", '[data-view-root="routines"]'],
  ["repos", '[data-view-root="repos"]'],
  ["artifacts", '[data-view-root="artifacts"]'],
  ["terminals", '[data-view-root="terminals"]'],
];

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  container = document.createElement("div");
  container.style.height = "100vh";
  container.style.display = "flex";
  container.style.flexDirection = "column";
  document.body.appendChild(container);
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  container.remove();
  localStorage.removeItem(SIDEBAR_STORAGE_KEY);
  localStorage.removeItem(LIST_RAIL_STORAGE_KEY);
  localStorage.removeItem(LIST_RAIL_WIDTH_STORAGE_KEY);
  vi.unstubAllGlobals();
  history.replaceState(null, "", location.pathname + location.search);
});

describe("LeashUi", () => {
  test("lists the same views in the same order, with Settings as a modal trigger on wide and under More on narrow", async () => {
    mount();
    const ids = MAIN_VIEW_MARKERS.map(([id]) => id);
    if (wide()) {
      await find('[data-nav="sidebar"]');
      const listed = [...document.querySelectorAll<HTMLElement>('[data-nav="sidebar"] [data-view]')].map((el) => el.dataset.view);
      // Settings opens as an overlay from the sidebar footer; Hosts from the host switcher.
      expect(listed).toEqual(ids);
      expect($('[data-nav="sidebar"] [data-settings-trigger]')).not.toBeNull();
      expect($('[data-nav="sidebar"] [data-search-trigger]')).not.toBeNull();
      expect($('[data-shell] [data-host="local"]')).not.toBeNull();

      // Search is the first item in the global left rail, on top of Sessions; Terminals is last after Repos.
      const navButtons = [...document.querySelectorAll<HTMLElement>('[data-nav="sidebar"] nav button')];
      expect(navButtons[0]?.hasAttribute("data-search-trigger")).toBe(true);
      expect(navButtons[1]?.dataset.view).toBe("sessions");
      expect(navButtons[navButtons.length - 1]?.dataset.view).toBe("terminals");

      // Fixed right-side topbar actions (search, terminal, + Shell, + New Session, approvals) are removed.
      const header = await find("[data-shell-header]");
      expect($("[data-palette-button]", header)).toBeNull();
      expect($("[data-header-terminal]", header)).toBeNull();
      expect($("[data-header-approvals]", header)).toBeNull();
      expect([...header.querySelectorAll("button")].map((b) => b.textContent?.trim())).not.toEqual(
        expect.arrayContaining(["+ Shell", "+ New Session"]),
      );
    } else {
      await find('[data-nav="tabs"]');
      const tabs = [...document.querySelectorAll<HTMLElement>('[data-nav="tabs"] [data-view]')].map((el) => el.dataset.view);
      expect(tabs).toEqual([...ids.slice(0, 4), "more"]);
      tap($('[data-nav="tabs"] [data-view="more"]'));
      const more = [...document.querySelectorAll<HTMLElement>('[role="dialog"] [data-view]')].map((el) => el.dataset.view);
      expect(more).toEqual([...ids.slice(4), "settings", "remotes"]);
      // No header bar on phones: each view has its own.
      expect($("[data-palette-button]")).toBeNull();
    }
  });

  test.skipIf(wide())("phones reach the palette and new session from More", async () => {
    mount();
    tap(await find('[data-nav="tabs"] [data-view="more"]'));
    tap(await find('[data-more="actions"] [data-action="palette"]'));
    await find('input[placeholder^="Search views"]');

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect($('input[placeholder^="Search views"]')).toBeNull());

    tap(await find('[data-nav="tabs"] [data-view="more"]'));
    tap(await find('[data-more="actions"] [data-action="new-session"]'));
    await find("[data-new-session]");
  });

  test("navigates every view and opens Settings as a modal on wide screens or page on narrow", async () => {
    mount();
    for (const [id, marker] of MAIN_VIEW_MARKERS) {
      await go(id);
      await find(marker);
    }
    await go("settings");
    if (wide()) {
      await find('[data-overlay="settings"] [data-settings-view][data-settings-mode="modal"]');
      // Underlying main view stays mounted while the overlay is open.
      expect($('[data-view-root="terminals"]')).not.toBeNull();
      tap(await find("[data-settings-close]"));
      await vi.waitFor(() => expect($('[data-overlay="settings"]')).toBeNull());

      // Cmd/Ctrl+, toggles the settings modal on wide screens.
      const apple = /Mac|iPhone|iPad|iPod/i.test(navigator.platform);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: apple, ctrlKey: !apple, bubbles: true }));
      await find('[data-overlay="settings"]');
      window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: apple, ctrlKey: !apple, bubbles: true }));
      await vi.waitFor(() => expect($('[data-overlay="settings"]')).toBeNull());
    } else {
      await find('[data-settings-view][data-settings-mode="page"]');
      await go("remotes");
      await find("[data-remotes-view]");
    }
  });

  test("opens a PR from the PR list", async () => {
    mount();
    await go("prs");
    tap(await find('[data-pr-id="acme/api#7"]'));
    await find('[data-pr-detail="acme/api#7"]');
    expect(location.hash).toBe(`#/prs/${encodeURIComponent("acme/api#7")}`);
  });

  test("opens a room from the sessions list and offers Remove via right-click or swipe-left", async () => {
    mount();
    const row = await find('[data-room-id="r1"]');
    expect($('[data-room-id="r1"] [aria-label^="Delete room"]')).toBeNull();
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    flush();
    if (wide()) {
      const remove = await find("[data-context-menu] [data-context-remove]");
      expect(remove.textContent).toContain("Remove");
      expect($('[data-phosphor-icon="trash"]', remove)).not.toBeNull();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      flush();
      expect($("[data-context-menu]")).toBeNull();
    } else {
      expect($("[data-context-menu]")).toBeNull();
      const wrapper = await swipeRowOpen(row);
      const remove = wrapper.querySelector<HTMLElement>('[data-swipe-action="remove"]')!;
      expect(remove.textContent).toContain("Remove");
      expect($('[data-phosphor-icon="trash"]', remove)).not.toBeNull();
      // Swipe right to close, then open the room.
      dispatchTouch(row, "touchstart", 200, 120);
      dispatchTouch(row, "touchmove", 300, 121);
      dispatchTouch(row, "touchend", 300, 121);
      await vi.waitFor(() => expect(wrapper.dataset.swipeOpen).toBe("false"));
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    tap(await find('[data-room-id="r1"] button'));
    await find('[data-room-chat="r1"]');
  });

  test("room Remove action opens the Delete room confirmation", async () => {
    mount();
    const row = await find('[data-room-id="r1"]');
    if (wide()) {
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
      flush();
      tap(await find("[data-context-menu] [data-context-remove]"));
    } else {
      const wrapper = await swipeRowOpen(row);
      tap(wrapper.querySelector('[data-swipe-action="remove"]'));
    }
    await vi.waitFor(() => expect($('[data-delete-room="r1"]')).not.toBeNull());
  });

  test("paused rooms show a filled pause icon, abbreviated cwd and the overflowing approvals counter", async () => {
    const paused = room("r1", {
      title: "Paused room",
      cwd: "/home/dev/work/auth",
      paused: true,
      pending_approvals: 2,
      max_bot_hops: 6,
      updated_at_ms: 1,
    });
    mount(paused);
    const row = await find('[data-room-id="r1"]');
    expect(row.textContent).toContain("~/work/auth");
    expect($('[data-room-status-slot="paused"] [data-phosphor-icon="pause-fill"]', row)).not.toBeNull();
    expect($('[data-room-status-slot="dot"]', row)).toBeNull();
    const badge = $("[data-notification-counter]", row)!;
    expect(badge.textContent).toBe("2");
    expect(badge.className).toContain("-top-[5.4px]");
    expect(badge.className).toContain("-right-[5.4px]");
    expect($("[data-room-time]", row)).not.toBeNull();
  });

  test("opens a session, its diff and a terminal", async () => {
    mount();
    tap(await find('[data-session-id="s1"] button'));
    await find('[data-session-chat="s1"]');

    tap(await find(wide() ? "[data-chat-actions-trigger]" : '[data-session-chat="s1"] [data-session-drawer-trigger]'));
    tap(await find('[data-drawer-action="diff"]'));
    await find('[data-session-chat="s1"] [data-diff-view]');
    await vi.waitFor(() => expect(requests.some((r) => r.path === "/api/sessions/s1/diff")).toBe(true));

    if (wide()) {
      // Launching a shell from the command palette opens a new shell in $HOME (~) in the Terminals view.
      tap(await find('[data-nav="sidebar"] [data-search-trigger]'));
      tap(await find('[data-command="action:new-shell"]'));
      await find('[data-view-root="terminals"] [data-terminal-view="t1"]');
    } else {
      tap(await find('[data-session-chat="s1"] [data-session-drawer-trigger]'));
      tap(await find('[data-drawer-action="term"]'));
      tap(await find('[data-session-chat="s1"] [data-segment-panel="term"] button'));
      await find('[data-session-chat="s1"] [data-terminal-view="t1"]');
    }
    const created = requests.filter((r) => r.method === "POST" && r.path === "/api/terminals");
    expect(created).toHaveLength(1);
    if (wide()) {
      expect(created[0]!.body).toEqual({ cwd: "~" });
    } else {
      expect(created[0]!.body).toMatchObject({ cwd: "/work/alpha", session_id: "s1" });
    }
  });

  test("the command palette offers views, sessions, rooms, terminals and the feature actions", async () => {
    if (!wide()) return;
    mount();
    tap(await find('[data-nav="sidebar"] [data-palette-button]'));
    await find("[data-command-palette]");
    const ids = await vi.waitFor(() => {
      const list = [...document.querySelectorAll<HTMLElement>("[data-command]")].map((el) => el.dataset.command);
      expect(list).toContain("room:r1");
      return list;
    });
    expect(ids).toEqual(
      expect.arrayContaining([
        "action:new-session",
        "action:new-shell",
        "action:refresh-prs",
        "action:toggle-sidebar",
        "action:toggle-list-rail",
        "view:terminals",
        "view:settings",
        "session:s1",
        "hosts:manage",
      ]),
    );
    expect(ids).not.toContain("action:toggle-terminal");
    // Each command once, now that the host switcher is created once.
    expect(new Set(ids).size).toBe(ids.length);

    tap($('[data-command="action:new-shell"]'));
    await find('[data-view-root="terminals"] [data-terminal-view="t1"]');
    expect(location.hash).toBe("#/terminals/t1");
  });

  test("collapses the second rail per view via bump handle and Cmd/Ctrl+Shift+/ and persists across restarts", async () => {
    if (!wide()) return;
    mount();
    const sessionsRail = () => $('[data-split-list][data-rail-id="sessions"]') as HTMLElement;
    await find('[data-split-list][data-rail-id="sessions"]');
    expect(sessionsRail().dataset.collapsed).toBe("false");

    // Click the right-border bump/collapse trigger on Sessions.
    const toggle = await find('[data-list-rail-toggle="sessions"]');
    expect(toggle.getAttribute("aria-label")).toBe("Collapse");
    tap(toggle);
    expect(sessionsRail().dataset.collapsed).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe("Expand");
    expect(JSON.parse(localStorage.getItem(LIST_RAIL_STORAGE_KEY) ?? "{}")).toEqual({ sessions: true });

    // Switching to PRs keeps PRs' rail expanded independently.
    await go("prs");
    const prsRail = () => $('[data-split-list][data-rail-id="prs"]') as HTMLElement;
    await find('[data-split-list][data-rail-id="prs"]');
    expect(prsRail().dataset.collapsed).toBe("false");

    // Cmd/Ctrl+Shift+/ toggles PRs' rail even while focused in an input.
    const input = document.createElement("input");
    container.appendChild(input);
    input.focus();
    const apple = /Mac|iPhone|iPad|iPod/i.test(navigator.platform);
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "?", code: "Slash", metaKey: apple, ctrlKey: !apple, shiftKey: true, bubbles: true }),
    );
    flush();
    expect(prsRail().dataset.collapsed).toBe("true");
    expect(JSON.parse(localStorage.getItem(LIST_RAIL_STORAGE_KEY) ?? "{}")).toEqual({ sessions: true, prs: true });

    // Remount restores persisted per-view state (URL is still #/prs, and Sessions also stays collapsed).
    dispose?.();
    mount();
    await find('[data-split-list][data-rail-id="prs"]');
    expect(prsRail().dataset.collapsed).toBe("true");
    await go("sessions");
    await find('[data-split-list][data-rail-id="sessions"]');
    expect(sessionsRail().dataset.collapsed).toBe("true");
    tap(await find('[data-list-rail-toggle="sessions"]'));
    expect(sessionsRail().dataset.collapsed).toBe("false");
  });

  test("resizes the second rail with min 220px, max 50%, shared persistence across views, and double-click reset", async () => {
    if (!wide()) return;
    mount();
    const sessionsRail = () => $('[data-split-list][data-rail-id="sessions"]') as HTMLElement;
    const splitEl = () => $('[data-split="side-by-side"]') as HTMLElement;
    const handle = await find('[data-list-rail-resize="sessions"]');

    const dragBy = (el: HTMLElement, dx: number) => {
      const startX = 400;
      el.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: startX, pointerId: 1, bubbles: true }));
      flush();
      window.dispatchEvent(new PointerEvent("pointermove", { button: 0, clientX: startX + dx, pointerId: 1, bubbles: true }));
      flush();
      window.dispatchEvent(new PointerEvent("pointerup", { button: 0, clientX: startX + dx, pointerId: 1, bubbles: true }));
      flush();
    };

    const maxAllowed = Math.floor(splitEl().getBoundingClientRect().width * 0.5);

    // Drag way past the right edge: capped at 50% of available split width.
    dragBy(handle, 900);
    expect(sessionsRail().style.width).toBe(`${maxAllowed}px`);
    expect(Number(localStorage.getItem(LIST_RAIL_WIDTH_STORAGE_KEY))).toBe(maxAllowed);

    // Drag way past the left edge: stops at 220px and does NOT collapse.
    dragBy(handle, -900);
    expect(sessionsRail().style.width).toBe(`${LIST_RAIL_MIN_WIDTH}px`);
    expect(sessionsRail().dataset.collapsed).toBe("false");
    expect(Number(localStorage.getItem(LIST_RAIL_WIDTH_STORAGE_KEY))).toBe(LIST_RAIL_MIN_WIDTH);

    // Drag to an intermediate custom width (+80px => 300px) and verify PRs shares the same width.
    dragBy(handle, 80);
    expect(sessionsRail().style.width).toBe("300px");
    expect(localStorage.getItem(LIST_RAIL_WIDTH_STORAGE_KEY)).toBe("300");

    await go("prs");
    const prsRail = await find('[data-split-list][data-rail-id="prs"]');
    expect(prsRail.style.width).toBe("300px");

    // Remounting restores the persisted width.
    dispose?.();
    mount();
    const restoredPrsRail = await find('[data-split-list][data-rail-id="prs"]');
    expect(restoredPrsRail.style.width).toBe("300px");

    // Double-clicking the resize border resets to default and clears storage.
    const prsHandle = await find('[data-list-rail-resize="prs"]');
    prsHandle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    flush();
    expect(restoredPrsRail.style.width).toBe("");
    expect(localStorage.getItem(LIST_RAIL_WIDTH_STORAGE_KEY)).toBeNull();
  });
});
