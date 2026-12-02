import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { createDaemonConnection } from "../src/daemon/connection";
import type { BotProfile, RoomDetail, SessionSummary, TerminalSummary } from "../src/daemon/generated/protocol";
import { SentinelUi } from "../src/features/SentinelUi";
import { TerminalEngineContext } from "../src/features/terminal/engine";
import { FakeWebSocket, fakePlatform } from "./fake-daemon";
import { room, session, terminal } from "./fixtures";
import { fakeEngines, file, fileDetail, summary } from "./helpers-diff-terminal";
import { prEntry, repoEntry, routineEntry, ticketRow, workFetch, worktree, type WorkRequest } from "./helpers-work";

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

function buttonByText(text: string, root: ParentNode = document): HTMLButtonElement {
  const found = [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => (b.textContent ?? "").trim() === text);
  if (!found) throw new Error(`no button "${text}"`);
  return found;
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

function mount() {
  requests = [];
  terminals = [];
  const platform = fakePlatform();
  const fetch = workFetch(
    {
      sessions: SESSIONS,
      prs: [prEntry("acme/api#7", { session_id: "s1" })],
      tickets: [ticketRow("PROJ-1")],
      routines: [routineEntry("nightly")],
      repoView: { roots: ["/work"], repos: [repoEntry("/work/alpha", [worktree("/work/alpha", { main: true })])] },
      handle: (req) => {
        const key = `${req.method} ${req.path}`;
        switch (key) {
          case "GET /api/rooms":
            return [ROOM];
          case "GET /api/rooms/r1":
            return { room: ROOM, messages: [], approvals: [], elicitations: [] } satisfies RoomDetail;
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
        <SentinelUi platform={platform} connection={connection} />
      </TerminalEngineContext>
    ),
    container,
  );
}

/** Through the sidebar on wide screens; the bottom tabs, or "More", on narrow ones. */
async function go(viewId: string) {
  if (wide()) {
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

const VIEW_MARKERS: Array<[string, string]> = [
  ["sessions", '[data-session-id="s1"]'],
  ["approvals", '[data-view-root="approvals"]'],
  ["prs", '[data-view-root="prs"]'],
  ["tickets", '[data-view-root="tickets"]'],
  ["routines", '[data-view-root="routines"]'],
  ["repos", '[data-view-root="repos"]'],
  ["agents", "[data-agents-view]"],
  ["settings", "[data-settings-view]"],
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
  vi.unstubAllGlobals();
  history.replaceState(null, "", location.pathname + location.search);
});

describe("SentinelUi", () => {
  test("lists the same views in the same order, with the overflow under More on narrow screens", async () => {
    mount();
    const ids = VIEW_MARKERS.map(([id]) => id);
    if (wide()) {
      await find('[data-nav="sidebar"]');
      const listed = [...document.querySelectorAll<HTMLElement>('[data-nav="sidebar"] [data-view]')].map((el) => el.dataset.view);
      // Hosts are switched from the sidebar's host switcher.
      expect(listed).toEqual(ids);
      expect($("[data-palette-button]")).not.toBeNull();
      expect($('[data-shell] [data-host="local"]')).not.toBeNull();
    } else {
      await find('[data-nav="tabs"]');
      const tabs = [...document.querySelectorAll<HTMLElement>('[data-nav="tabs"] [data-view]')].map((el) => el.dataset.view);
      expect(tabs).toEqual([...ids.slice(0, 4), "more"]);
      tap($('[data-nav="tabs"] [data-view="more"]'));
      const more = [...document.querySelectorAll<HTMLElement>('[role="dialog"] [data-view]')].map((el) => el.dataset.view);
      expect(more).toEqual([...ids.slice(4), "remotes"]);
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

  test("navigates every view", async () => {
    mount();
    for (const [id, marker] of VIEW_MARKERS) {
      await go(id);
      await find(marker);
    }
    if (!wide()) {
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

  test("opens a room from the sessions list", async () => {
    mount();
    tap(await find('[data-room-id="r1"] button'));
    await find('[data-room-chat="r1"]');
  });

  test("opens a session, its diff and a terminal", async () => {
    mount();
    tap(await find('[data-session-id="s1"] button'));
    await find('[data-session-chat="s1"]');

    if (wide()) {
      tap(await find('[data-session-chat="s1"] [data-segment-tab="diff"]'));
    } else {
      tap(await find('[data-session-chat="s1"] [data-session-drawer-trigger]'));
      tap(await find('[data-drawer-action="diff"]'));
    }
    await find('[data-session-chat="s1"] [data-diff-view]');
    await vi.waitFor(() => expect(requests.some((r) => r.path === "/api/sessions/s1/diff")).toBe(true));

    if (wide()) {
      // The header's "+ Shell" opens one in the selected session's folder, in the drawer.
      tap(buttonByText("+ Shell"));
      await find('[data-terminal-drawer] [data-terminal-view="t1"]');
    } else {
      tap(await find('[data-session-chat="s1"] [data-session-drawer-trigger]'));
      tap(await find('[data-drawer-action="term"]'));
      tap(await find('[data-session-chat="s1"] [data-segment-panel="term"] button'));
      await find('[data-session-chat="s1"] [data-terminal-view="t1"]');
    }
    const created = requests.filter((r) => r.method === "POST" && r.path === "/api/terminals");
    expect(created).toHaveLength(1);
    expect(created[0]!.body).toMatchObject({ cwd: "/work/alpha", session_id: "s1" });
  });

  test("the command palette offers views, sessions, rooms, terminals and the feature actions", async () => {
    if (!wide()) return;
    mount();
    tap(await find("[data-palette-button]"));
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
        "action:toggle-terminal",
        "action:refresh-prs",
        "view:settings",
        "session:s1",
        "hosts:manage",
      ]),
    );
    // Each command once, now that the host switcher is created once.
    expect(new Set(ids).size).toBe(ids.length);

    tap($('[data-command="action:new-shell"]'));
    await find('[data-terminal-drawer] [data-terminal-view="t1"]');
  });
});
