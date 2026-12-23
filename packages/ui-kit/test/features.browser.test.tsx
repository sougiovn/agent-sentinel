import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { LeashProviders, LeashShell } from "../src/app/LeashApp";
import type {
  AgentCommandInfo,
  DirListing,
  PendingApproval,
  PendingElicitation,
  RoomMemberSummary,
  LeashConfig,
  SessionSummary,
  SessionTodos,
  TimelineItem,
} from "../src/daemon/generated/protocol";
import { approvalsShellView } from "../src/features/approvals/Approvals";
import type { FeatureSlots } from "../src/features/context";
import { LeashFeatures } from "../src/features/LeashFeatures";
import { HeaderBreadcrumb } from "../src/features/HeaderBreadcrumb";
import { sessionsShellView } from "../src/features/sessions/SessionsView";
import { isApplePlatform } from "../src/lib/device";
import type { Platform } from "../src/platform";
import { PROTOCOL_VERSION } from "../src/daemon/generated/protocol";
import { FakeWebSocket, fakeConnection, fakePlatform, fakeStatus, type FakeDaemonOptions, type FakeRequest } from "./fake-daemon";
import { agentCatalog, approval, room, session } from "./fixtures";
import { prEntry, repoEntry, routineEntry, routineItemRow, worktree } from "./helpers-work";

// The suite runs once per viewport instance in vitest.config.ts.
const wide = window.innerWidth >= 1024;

const slots: FeatureSlots = {
  renderDiff: (p) => <p data-testid="diff">{p.session.id}</p>,
  renderTerminal: (p) => <p data-testid="terminal">{p.terminalId}</p>,
};

function TestShell() {
  const views = [sessionsShellView(), approvalsShellView()];
  return <LeashShell views={views} headerLeft={wide ? <HeaderBreadcrumb views={views} /> : undefined} />;
}

let container: HTMLDivElement;
let dispose: (() => void) | undefined;
let requests: FakeRequest[];

function mount(options: FakeDaemonOptions = {}, platformOverrides: Partial<Platform> = {}) {
  requests = [];
  const platform = fakePlatform(platformOverrides);
  const connection = fakeConnection(platform, { requests, ...options });
  dispose = render(
    () => (
      <LeashProviders platform={platform} connection={connection}>
        <LeashFeatures slots={slots}>
          <TestShell />
        </LeashFeatures>
      </LeashProviders>
    ),
    container,
  );
}

const $ = (selector: string, root: ParentNode = document) => root.querySelector<HTMLElement>(selector);
const $$ = (selector: string, root: ParentNode = document) => [...root.querySelectorAll<HTMLElement>(selector)];

function buttons(label: string | RegExp, root: ParentNode = document): HTMLButtonElement[] {
  return [...root.querySelectorAll<HTMLButtonElement>("button")].filter((b) => {
    const text = (b.textContent ?? "").trim();
    return typeof label === "string" ? text === label : label.test(text);
  });
}

function button(label: string | RegExp, root: ParentNode = document): HTMLButtonElement {
  const found = buttons(label, root);
  if (found.length === 0) throw new Error(`no button "${label}"`);
  return found[0]!;
}

// Signal writes commit on the next flush; a user's next keystroke or tap always comes after it.
function typeInto(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  el.value = value;
  el.dispatchEvent(new InputEvent("input", { bubbles: true }));
  flush();
}

function tap(el: HTMLElement) {
  el.click();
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

function choose(el: HTMLSelectElement, value: string) {
  el.value = value;
  el.dispatchEvent(new Event("change", { bubbles: true }));
  flush();
}

const optionValues = (el: HTMLElement | null) => [...(el as HTMLSelectElement).options].map((o) => o.value);

const sent = (method: string, path: string) => requests.filter((r) => r.method === method && r.path === path);

async function chatFor(id: string): Promise<HTMLElement> {
  return vi.waitFor(() => {
    const chat = $(`[data-split-detail] [data-session-chat="${id}"] [data-prompt-input]`);
    expect(chat).not.toBeNull();
    return $(`[data-session-chat="${id}"]`)!;
  });
}

async function openStream(): Promise<FakeWebSocket> {
  const ws = await vi.waitFor(() => {
    const latest = FakeWebSocket.latest();
    expect(latest).toBeDefined();
    return latest!;
  });
  ws.open();
  return ws;
}

const SESSIONS: SessionSummary[] = [
  session("s1", { title: "Alpha one", cwd: "/work/alpha", status: "running", agent: "claude", updated_at_ms: 400 }),
  session("s2", { title: "Alpha two", cwd: "/work/alpha", agent: "codex", updated_at_ms: 300 }),
  session("s3", { title: "Beta", cwd: "/work/beta", agent: "claude", updated_at_ms: 200 }),
  session("s4", { title: "Finished", cwd: "/work/beta", status: "exited", agent: "claude", updated_at_ms: 100 }),
];

function dirListing(path: string, names: Array<[string, boolean?]>, extra: Partial<DirListing> = {}): DirListing {
  return {
    path,
    parent: path === "/" ? null : path.slice(0, path.lastIndexOf("/")) || "/",
    home: "/home/dev",
    truncated: false,
    entries: names.map(([name, git]) => ({
      name,
      path: `${path === "/" ? "" : path}/${name}`,
      hidden: name.startsWith("."),
      git: git ?? false,
    })),
    ...extra,
  };
}

beforeEach(() => {
  localStorage.clear();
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
  localStorage.clear();
  vi.unstubAllGlobals();
  history.replaceState(null, "", location.pathname + location.search);
});

describe("sessions", () => {
  test("lists sessions grouped by folder, most recent first, with finished ones under Done", async () => {
    mount({ sessions: SESSIONS });
    await vi.waitFor(() => expect($$("[data-session-list] [data-session-id]")).toHaveLength(3));

    const groups = $$("[data-session-list] [data-session-group]").map((g) => g.dataset.sessionGroup);
    expect(groups).toEqual(["/work/alpha", "/work/beta", "done"]);
    const alpha = $('[data-session-group="/work/alpha"]')!;
    expect($$("[data-session-id]", alpha).map((r) => r.dataset.sessionId)).toEqual(["s1", "s2"]);
    // Each card leads with the agent's logo, left of the status dot.
    const icon = $('[data-session-id="s2"] [data-agent-icon]', alpha)!;
    expect(icon.dataset.agentIcon).toBe("codex");
    expect((icon as HTMLImageElement).alt).toBe("Codex");
    expect(icon.nextElementSibling?.className).toContain("rounded-full");

    const done = $('[data-session-group="done"]')!;
    expect(done.textContent).toContain("Done (1)");
    button(/Done \(1\)/, done).click();
    await vi.waitFor(() => expect($('[data-session-id="s4"]', done)).not.toBeNull());
  });

  test("the filter matches title, folder and agent", async () => {
    mount({ sessions: SESSIONS });
    await vi.waitFor(() => expect($$("[data-session-list] [data-session-id]")).toHaveLength(3));
    typeInto($('[data-session-list] input[type="search"]') as HTMLInputElement, "codex");
    await vi.waitFor(() =>
      expect($$("[data-session-list] [data-session-id]").map((r) => r.dataset.sessionId)).toEqual(["s2"]),
    );
  });

  test("renders the refactored row: home-abbreviated cwd, bottom meta, icon counts and link tooltips", async () => {
    const opened: string[] = [];
    const s1 = session("s1", {
      title: "Refactor rail",
      cwd: "/home/dev/work/app",
      agent: "opencode",
      status: "running",
      worktree_branch: "feat/a",
      pending_approvals: 0,
      pending_elicitations: 1,
      queued_prompts: 2,
      eval_cost_usd: 1.5,
      updated_at_ms: Date.now() - 60_000,
    });
    const prs = [
      prEntry("acme/api#7", { session_id: "s1", title: "Fix login", url: "https://github.com/acme/api/pull/7" }),
      prEntry("acme/api#8", { session_id: "s1", title: "Follow up", url: "https://github.com/acme/api/pull/8" }),
    ];
    const routines = [
      routineEntry("jira", {
        items: [
          routineItemRow("jira", "ENG-1", {
            session_id: "s1",
            title: "Ticket one",
            url: "https://tracker.test/browse/ENG-1",
          }),
        ],
      }),
    ];
    const repoView = {
      roots: ["/home/dev/work"],
      repos: [
        repoEntry("/home/dev/work/app", [
          worktree("/home/dev/work/app", { branch: "feat/a", main: true, prs: ["acme/api#7"] }),
          worktree("/home/dev/work/app-wt", { branch: "feat/b", prs: ["acme/api#8"] }),
        ]),
      ],
    };
    mount(
      {
        sessions: [s1],
        approvals: [approval("s1", "a1"), approval("s1", "a2")],
        handle: (req) => {
          if (req.method === "GET" && req.path === "/api/prs") return prs;
          if (req.method === "GET" && req.path === "/api/routines") return routines;
          if (req.method === "GET" && req.path === "/api/repos") return repoView;
          return undefined;
        },
      },
      { openExternal: async (url) => void opened.push(url) },
    );

    const row = await vi.waitFor(() => {
      const el = $('[data-session-id="s1"]');
      expect(el).not.toBeNull();
      return el!;
    });
    await vi.waitFor(() => expect($("[data-pr-indicator]", row)).not.toBeNull());

    expect($("[data-session-count]")?.textContent).toBe("1");
    expect(row.textContent).toContain("~/work/app");
    expect(row.textContent).not.toContain("/home/dev/work/app");
    expect(row.querySelector(".animate-pulse")).toBeNull();
    expect($('[data-session-id="s1"] [aria-label^="Delete session"]')).toBeNull();

    const badge = $("[data-notification-counter]", row)!;
    expect(badge.textContent).toBe("3");
    expect(badge.getAttribute("aria-label")).toBe("2 approvals · 1 question");
    expect(badge.className).toContain("-top-[5.4px]");
    expect(badge.className).toContain("-right-[5.4px]");

    const dot = $('[data-session-status-slot="dot"]', row)!;
    expect(dot.className).toContain("bg-status-active");

    const more = $("[data-branch-more]", row)!;
    expect(more.textContent).toBe("+1");
    more.focus();
    flush();
    const branchTip = await vi.waitFor(() => {
      const tip = $$("[data-hover-tip]").find((el) => el.textContent?.includes("feat/b"));
      expect(tip).toBeDefined();
      return tip!;
    });
    expect(branchTip.textContent).toContain("feat/a");
    more.blur();
    flush();

    const footer = row.lastElementChild as HTMLElement;
    expect($("[data-pr-indicator]", footer)?.textContent).toBe("2");
    expect($("[data-queued-indicator]", footer)?.textContent).toBe("2");
    expect($("[data-ticket-indicator]", footer)?.textContent).toBe("1");
    expect($("[data-session-cost]", footer)?.textContent).toBe("$1.50");
    expect($("[data-session-time]", footer)).not.toBeNull();

    $("[data-pr-indicator]", footer)!.click();
    flush();
    const prTip = await vi.waitFor(() => {
      const tip = $$("[data-hover-tip]").find((el) => el.textContent?.includes("Pull requests (2)"));
      expect(tip).toBeDefined();
      return tip!;
    });
    expect(prTip.textContent).toContain("Fix login");
    expect(prTip.textContent).toContain("Follow up");
    ($('a[href="https://github.com/acme/api/pull/7"]', prTip) as HTMLAnchorElement).click();
    flush();
    expect(opened).toEqual(["https://github.com/acme/api/pull/7"]);

    $("[data-ticket-indicator]", footer)!.click();
    flush();
    const ticketTip = await vi.waitFor(() => {
      const tip = $$("[data-hover-tip]").find((el) => el.textContent?.includes("Tickets (1)"));
      expect(tip).toBeDefined();
      return tip!;
    });
    expect(ticketTip.textContent).toContain("ENG-1");
    expect($('a[href="https://tracker.test/browse/ENG-1"]', ticketTip)).not.toBeNull();
  });

  test("uses flat status colors, filled pause icon and warning-circle error without last_error text", async () => {
    const sessions = [
      session("s-idle", { title: "Idle", cwd: "/work/a", status: "idle", updated_at_ms: 50 }),
      session("s-run", { title: "Run", cwd: "/work/a", status: "running", updated_at_ms: 40 }),
      session("s-wait", { title: "Wait", cwd: "/work/a", status: "waiting_approval", updated_at_ms: 30 }),
      session("s-pause", { title: "Pause", cwd: "/work/a", status: "running", paused: true, updated_at_ms: 20 }),
      session("s-err", { title: "Err", cwd: "/work/a", status: "error", last_error: "secret last error text", updated_at_ms: 10 }),
    ];
    mount({ sessions });
    await vi.waitFor(() => expect($$("[data-session-list] [data-session-id]")).toHaveLength(5));
    expect($("[data-session-list] .animate-pulse")).toBeNull();
    expect($('[data-session-id="s-idle"] [data-session-status-slot="dot"]')?.className).toContain("bg-status-idle");
    expect($('[data-session-id="s-run"] [data-session-status-slot="dot"]')?.className).toContain("bg-status-active");
    expect($('[data-session-id="s-wait"] [data-session-status-slot="dot"]')?.className).toContain("bg-status-waiting");

    const paused = $('[data-session-id="s-pause"]')!;
    expect($('[data-session-status-slot="paused"] [data-phosphor-icon="pause-fill"]', paused)).not.toBeNull();
    expect($('[data-session-status-slot="dot"]', paused)).toBeNull();

    const error = $('[data-session-id="s-err"]')!;
    expect($('[data-session-status-slot="error"] [data-phosphor-icon="warning-circle"]', error)).not.toBeNull();
    expect(error.textContent).not.toContain("secret last error text");
  });

  test("hides routine-owned sessions from the rail and from the header count", async () => {
    const normal = session("normal", { title: "Normal", cwd: "/work/a", updated_at_ms: 10 });
    const routineSession = session("routine-s", { title: "Nightly", cwd: "/work/a", status: "running", updated_at_ms: 20 });
    const routine = routineEntry("nightly", { session_id: "routine-s" });
    mount({
      sessions: [normal, routineSession],
      handle: (req) => {
        if (req.method === "GET" && req.path === "/api/routines") return [routine];
        return undefined;
      },
    });
    await vi.waitFor(() => expect($('[data-session-id="normal"]')).not.toBeNull());
    expect($('[data-session-id="routine-s"]')).toBeNull();
    expect($("[data-session-count]")?.textContent).toBe("1");
  });

  test("idle sessions with unread updates turn green until opened", async () => {
    mount({
      sessions: [
        session("s-a", { title: "Selected", cwd: "/work/a", status: "idle", updated_at_ms: 300 }),
        session("s-b", { title: "Other", cwd: "/work/a", status: "idle", updated_at_ms: 100 }),
      ],
    });
    await vi.waitFor(() => expect($('[data-session-id="s-b"]')).not.toBeNull());
    flush();
    await vi.waitFor(() => {
      const stored = JSON.parse(localStorage.getItem("leash_session_read") ?? "{}") as Record<string, number>;
      expect(stored["local:s-b"]).toBe(100);
    });
    const ws = await openStream();
    ws.emit({
      type: "session_updated",
      session: session("s-b", { title: "Other", cwd: "/work/a", status: "idle", updated_at_ms: 400 }),
    });
    flush();
    await vi.waitFor(() => expect($('[data-session-id="s-b"]')?.dataset.sessionUnread).toBe("true"));
    expect($('[data-session-id="s-b"] [data-session-status-slot="dot"]')?.className).toContain("bg-status-unread");

    $('[data-session-id="s-b"] button')!.click();
    flush();
    await vi.waitFor(() => expect($('[data-session-id="s-b"]')?.dataset.sessionUnread).toBeUndefined());
    expect($('[data-session-id="s-b"] [data-session-status-slot="dot"]')?.className).toContain("bg-status-idle");
  });

  test("right-click opens the Remove menu on wide screens but is suppressed on mobile", async () => {
    mount({ sessions: [session("s1", { title: "Only", cwd: "/work/a" })] });
    const row = await vi.waitFor(() => {
      const el = $('[data-session-id="s1"]');
      expect(el).not.toBeNull();
      return el!;
    });
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 24, clientY: 24 }));
    flush();
    if (wide) {
      expect($("[data-context-menu]")).not.toBeNull();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      flush();
      expect($("[data-context-menu]")).toBeNull();
    } else {
      expect($("[data-context-menu]")).toBeNull();
    }
  });

  test("long-press opens the Remove menu on touch only on wide screens", async () => {
    mount({ sessions: [session("s1", { title: "Touch", cwd: "/work/a" })] });
    const row = await vi.waitFor(() => {
      const el = $('[data-session-id="s1"]');
      expect(el).not.toBeNull();
      return el!;
    });
    row.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", pointerId: 1, clientX: 20, clientY: 20 }),
    );
    if (wide) {
      await vi.waitFor(() => expect($("[data-context-menu]")).not.toBeNull(), { timeout: 1500 });
      row.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, pointerType: "touch", pointerId: 1, clientX: 20, clientY: 20 }),
      );
      flush();
      expect($("[data-context-menu] [data-context-remove]")?.textContent).toContain("Remove");
    } else {
      await new Promise((resolve) => setTimeout(resolve, 650));
      flush();
      expect($("[data-context-menu]")).toBeNull();
      row.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, pointerType: "touch", pointerId: 1, clientX: 20, clientY: 20 }),
      );
    }
  });

  test("mobile rows reveal actions by swiping left instead of a long-press menu", async () => {
    if (wide) return;
    mount({
      sessions: [session("s1", { title: "Swipe", cwd: "/work/a" })],
      rooms: [],
    });
    const row = await vi.waitFor(() => {
      const el = $('[data-session-id="s1"]');
      expect(el).not.toBeNull();
      return el!;
    });
    const wrapper = row.closest<HTMLElement>("[data-swipe-row]")!;
    expect(wrapper).not.toBeNull();
    expect(wrapper.dataset.swipeOpen).toBe("false");

    dispatchTouch(row, "touchstart", 300, 120);
    dispatchTouch(row, "touchmove", 120, 121);
    dispatchTouch(row, "touchend", 120, 121);
    await vi.waitFor(() => expect(wrapper.dataset.swipeOpen).toBe("true"));
    expect($('[data-swipe-action="create-project"]')).not.toBeNull();
    expect($('[data-swipe-action="attach-project"]')).not.toBeNull();
    expect($('[data-swipe-action="remove"]')).not.toBeNull();

    // Tapping the opened card closes it without selecting the session.
    await new Promise((resolve) => setTimeout(resolve, 150));
    $('[data-session-id="s1"] button')!.click();
    flush();
    await vi.waitFor(() => expect(wrapper.dataset.swipeOpen).toBe("false"));
    expect($("[data-session-chat]")).toBeNull();

    // Swipe again and remove through the revealed action.
    dispatchTouch(row, "touchstart", 300, 120);
    dispatchTouch(row, "touchmove", 120, 121);
    dispatchTouch(row, "touchend", 120, 121);
    await vi.waitFor(() => expect(wrapper.dataset.swipeOpen).toBe("true"));
    $('[data-swipe-action="remove"]')!.click();
    flush();
    await vi.waitFor(() => expect($('[data-delete-session="s1"]')).not.toBeNull());
  });

  test(wide ? "selecting a session shows its chat beside the list" : "selecting a session pushes its chat", async () => {
    mount({ sessions: SESSIONS });
    await vi.waitFor(() => expect($('[data-session-id="s3"]')).not.toBeNull());

    if (wide) {
      // Wide screens open the latest session rather than an empty pane.
      await chatFor("s1");
      expect(location.hash).toBe("#/session/s1");
    }

    button(/^Beta/, $('[data-session-id="s3"]')!).click();
    await chatFor("s3");
    expect(location.hash).toBe("#/session/s3");

    if (wide) {
      expect($('[data-split="side-by-side"]')).not.toBeNull();
      expect($("[data-session-list]")?.closest("[aria-hidden]")).toBeNull();
      expect($('[data-nav="sidebar"]')).not.toBeNull();
    } else {
      expect($('[data-split="stacked"]')).not.toBeNull();
      // The list stays mounted under the pushed chat, and the tabs make room for the composer.
      expect($("[data-session-list]")?.closest('[aria-hidden="true"]')).not.toBeNull();
      expect($('[data-nav="tabs"]')?.hidden).toBe(true);

      $('button[aria-label="Back to sessions"]', $('[data-session-chat="s3"]')!)!.click();
      await vi.waitFor(() => expect($("[data-session-chat]")).toBeNull());
      // Back popped the entry the chat pushed.
      expect(location.hash).not.toContain("session/");
      expect($('[data-nav="tabs"]')?.hidden).toBe(false);
    }
  });

  test("a deep link opens the session, also after the app started", async () => {
    history.replaceState(null, "", "#/session/s2");
    mount({ sessions: SESSIONS });
    await chatFor("s2");

    location.hash = "#/session/s3";
    await chatFor("s3");
  });

  test("the agent's title shows live, and the info sheet renames the session", async () => {
    history.replaceState(null, "", "#/session/s3");
    mount({
      sessions: SESSIONS,
      handle: (req) =>
        req.method === "PATCH" && req.path === "/api/sessions/s3"
          ? session("s3", { title: "Beta fixes", title_source: "explicit", cwd: "/work/beta", agent: "claude" })
          : undefined,
    });
    // Opening the stream reloads the sessions, so it goes first.
    const ws = await openStream();
    await chatFor("s3");
    // The chat re-renders on updates, so look it up each time.
    const header = () =>
      wide
        ? $("[data-breadcrumb-session-name]")?.textContent
        : $('[data-session-chat="s3"] h1')?.textContent;
    // The agent names its session after the first prompt (ACP session_info_update). Sent until it
    // lands, since the chat's own load can still overwrite it with the stored title.
    const named = session("s3", { title: "Fix flaky login test", title_source: "agent", cwd: "/work/beta", agent: "claude" });
    await vi.waitFor(() => {
      ws.emit({ type: "session_updated", session: named });
      expect(header()).toBe("Fix flaky login test");
    });

    if (wide) {
      $("[data-breadcrumb-session-name]")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      flush();
      const input = (await vi.waitFor(() => {
        const el = $("[data-breadcrumb-title-input]") as HTMLInputElement | null;
        expect(el).not.toBeNull();
        return el!;
      })) as HTMLInputElement;
      expect(input.value).toBe("Fix flaky login test");
      typeInto(input, "  Beta fixes ");
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      flush();
    } else {
      tap($('[data-session-chat="s3"] [data-session-title-trigger]')!);
      const sheet = await vi.waitFor(() => {
        const el = $("[data-session-metadata-sheet]");
        expect(el).not.toBeNull();
        return el!;
      });
      const input = $("#session-title-s3", sheet) as HTMLInputElement;
      expect(input.value).toBe("Fix flaky login test");
      expect(buttons("Rename", sheet)).toHaveLength(0);
      typeInto(input, "  Beta fixes ");
      button("Rename", sheet).click();
    }
    await vi.waitFor(() => expect(sent("PATCH", "/api/sessions/s3")).toHaveLength(1));
    expect(sent("PATCH", "/api/sessions/s3")[0]!.body).toEqual({ title: "Beta fixes" });
    await vi.waitFor(() => expect(header()).toBe("Beta fixes"));
  });

  test("a tapped push notification opens its session", async () => {
    let navigate: ((url: string, sessionId: string | null) => void) | undefined;
    mount({ sessions: SESSIONS }, { onNavigate: (handler) => ((navigate = handler), () => {}) });
    await vi.waitFor(() => expect($('[data-session-id="s2"]')).not.toBeNull());
    navigate!("#/session/s2", "s2");
    await chatFor("s2");
    expect(location.hash).toBe("#/session/s2");
  });

  test("an unknown session shows the load error", async () => {
    history.replaceState(null, "", "#/session/missing");
    mount({ sessions: SESSIONS });
    await vi.waitFor(() => expect($('[data-session-chat="missing"]')?.textContent).toContain("session not found"));
  });
});

describe("chat", () => {
  async function tinyPng(): Promise<File> {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 2;
    canvas.getContext("2d")!.fillRect(0, 0, 2, 2);
    const blob = await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!), "image/png"));
    return new File([blob], "shot.png", { type: "image/png" });
  }

  test("sending a prompt posts the text and images, then shows it queued", async () => {
    history.replaceState(null, "", "#/session/s1");
    mount({
      sessions: SESSIONS,
      handle: (req) =>
        req.method === "POST" && req.path === "/api/sessions/s1/prompt"
          ? { ok: true, queued: true, queue_id: "q1", queued_prompts: 1 }
          : undefined,
    });
    const ws = await openStream();
    const chat = await chatFor("s1");

    const input = $('input[type="file"][data-attach-input]', chat) as HTMLInputElement;
    const files = new DataTransfer();
    files.items.add(await tinyPng());
    input.files = files.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect($('[aria-label="Remove image"]', chat)).not.toBeNull());

    typeInto($("[data-prompt-input]", chat) as HTMLTextAreaElement, "  fix the tests  ");
    // The session is running, so the prompt is queued behind the current turn.
    const queue = $('button[aria-label="Queue prompt"]', chat) as HTMLButtonElement;
    expect(queue.querySelector('[data-phosphor-icon="arrow-up"]')).not.toBeNull();
    queue.click();

    await vi.waitFor(() => expect(sent("POST", "/api/sessions/s1/prompt")).toHaveLength(1));
    const body = sent("POST", "/api/sessions/s1/prompt")[0]!.body as { text: string; images: Array<{ mime_type: string; data_b64: string }> };
    expect(body.text).toBe("fix the tests");
    expect(body.images).toHaveLength(1);
    expect(body.images[0]!.mime_type).toBe("image/png");
    expect(body.images[0]!.data_b64.length).toBeGreaterThan(0);
    expect(($("[data-prompt-input]", chat) as HTMLTextAreaElement).value).toBe("");

    ws.emit({
      type: "queue_updated",
      session_id: "s1",
      queue: [{ id: "q1", text: "fix the tests", images: [], created_at_ms: 1 }],
    } as never);
    await vi.waitFor(() => expect($('[data-queued-prompt="q1"]', chat)).not.toBeNull());
    expect($('[data-queued-prompt="q1"] [data-queued-clock]', chat)).not.toBeNull();
    expect($('[data-queued-prompt="q1"]', chat)?.textContent).toContain("fix the tests");
  });

  test("the composer's single action button flips between send and stop", async () => {
    history.replaceState(null, "", "#/session/s1");
    mount({
      sessions: SESSIONS,
      handle: (req) =>
        req.method === "POST" && req.path === "/api/sessions/s1/prompt"
          ? { ok: true, queued: true, queue_id: "q1", queued_prompts: 1 }
          : undefined,
    });
    const chat = await chatFor("s1");
    const input = $("[data-prompt-input]", chat) as HTMLTextAreaElement;

    // Running, empty and unfocused: only the stop button.
    expect($('button[aria-label="Stop current turn"]', chat)).not.toBeNull();
    expect($('button[aria-label="Queue prompt"]', chat)).toBeNull();

    // Focusing the box brings the arrow back, disabled until there is a draft.
    input.focus();
    flush();
    const arrow = $('button[aria-label="Queue prompt"]', chat) as HTMLButtonElement;
    expect(arrow).not.toBeNull();
    expect(arrow.disabled).toBe(true);

    // A draft keeps the arrow even when the box loses focus.
    typeInto(input, "next question");
    expect(arrow.disabled).toBe(false);
    input.blur();
    flush();
    expect($('button[aria-label="Stop current turn"]', chat)).toBeNull();

    // Sending clears the draft (and releases the box), so stop takes over again.
    input.focus();
    flush();
    tap(arrow);
    await vi.waitFor(() => expect(sent("POST", "/api/sessions/s1/prompt")).toHaveLength(1));
    await vi.waitFor(() => expect($('button[aria-label="Stop current turn"]', chat)).not.toBeNull());
    expect($('button[aria-label="Queue prompt"]', chat)).toBeNull();
    expect(document.activeElement).not.toBe(input);

    tap($('button[aria-label="Stop current turn"]', chat)!);
    await vi.waitFor(() => expect(sent("POST", "/api/sessions/s1/cancel")).toHaveLength(1));
  });

  test("attaching a text file shows a chip and sends its contents", async () => {
    history.replaceState(null, "", "#/session/s1");
    mount({
      sessions: SESSIONS,
      handle: (req) =>
        req.method === "POST" && req.path === "/api/sessions/s1/prompt"
          ? { ok: true, queued: true, queue_id: "q1", queued_prompts: 1 }
          : undefined,
    });
    const chat = await chatFor("s1");
    expect($("[data-composer-surface]", chat)?.className).toContain(wide ? "rounded-[10px]" : "rounded-[28px]");
    expect($('button[aria-label="Attach image or text file"] [data-phosphor-icon="plus"]', chat)).not.toBeNull();

    const input = $('input[type="file"][data-attach-input]', chat) as HTMLInputElement;
    const files = new DataTransfer();
    files.items.add(new File(["hello from a file"], "notes.txt", { type: "text/plain" }));
    input.files = files.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));

    const chip = await vi.waitFor(() => {
      const el = $("[data-file-attachment]", chat);
      expect(el).not.toBeNull();
      return el!;
    });
    expect(chip.textContent).toContain("notes.txt");
    expect(chip.textContent).toContain("17 B");

    typeInto($("[data-prompt-input]", chat) as HTMLTextAreaElement, "summarize");
    const queue = $('button[aria-label="Queue prompt"]', chat) as HTMLButtonElement;
    queue.click();

    await vi.waitFor(() => expect(sent("POST", "/api/sessions/s1/prompt")).toHaveLength(1));
    const body = sent("POST", "/api/sessions/s1/prompt")[0]!.body as {
      text: string;
      files: Array<{ name: string; mime_type: string; size: number; data_b64: string }>;
    };
    expect(body.text).toBe("summarize");
    expect(body.files).toHaveLength(1);
    expect(body.files[0]!.name).toBe("notes.txt");
    expect(body.files[0]!.mime_type).toBe("text/plain");
    expect(body.files[0]!.size).toBe(17);
    expect(atob(body.files[0]!.data_b64)).toBe("hello from a file");
  });

  test("a user message shows attached text files", async () => {
    history.replaceState(null, "", "#/session/s1");
    mount({
      sessions: SESSIONS,
      timeline: [
        {
          type: "user_message",
          id: "u1",
          text: "check this",
          files: [{ name: "notes.txt", mime_type: "text/plain", size: 5 }],
          ts_ms: 1,
        },
      ],
    });
    const chat = await chatFor("s1");
    const chip = await vi.waitFor(() => {
      const el = $('[data-timeline="user_message"] [data-file-attachment]', chat);
      expect(el).not.toBeNull();
      return el!;
    });
    expect(chip.textContent).toContain("notes.txt");
  });

  test("the queued prompt's back arrow returns it to the composer", async () => {
    history.replaceState(null, "", "#/session/s1");
    mount({
      sessions: SESSIONS,
      handle: (req) => {
        if (req.method === "GET" && req.path === "/api/sessions/s1") {
          return {
            session: SESSIONS.find((s) => s.id === "s1"),
            timeline: [],
            approvals: [],
            queued_prompts: [
              {
                id: "q1",
                text: "fix the tests",
                images: [],
                files: [
                  {
                    data_b64: btoa("file body"),
                    mime_type: "text/plain",
                    name: "notes.txt",
                    size: 9,
                  },
                ],
                created_at_ms: 1,
              },
            ],
          };
        }
        if (req.method === "DELETE" && req.path === "/api/sessions/s1/queue/q1") {
          return { ok: true, removed: true };
        }
        return undefined;
      },
    });
    const chat = await chatFor("s1");
    const edit = await vi.waitFor(() => {
      const el = $('button[aria-label="Edit queued prompt"]', chat);
      expect(el).not.toBeNull();
      return el!;
    });
    expect(edit.querySelector('[data-phosphor-icon="pencil-simple"]')).not.toBeNull();
    expect(
      $('[data-queued-prompt="q1"] button[aria-label="Remove queued prompt"] [data-phosphor-icon="x"]', chat),
    ).not.toBeNull();
    expect($('[data-queued-prompt="q1"] [data-file-attachment]', chat)?.textContent).toContain("notes.txt");

    tap(edit);
    await vi.waitFor(() =>
      expect(($("[data-prompt-input]", chat) as HTMLTextAreaElement).value).toBe("fix the tests"),
    );
    expect($('[data-composer-surface] [data-file-attachment]', chat)?.textContent).toContain("notes.txt");
    expect(sent("DELETE", "/api/sessions/s1/queue/q1")).toHaveLength(1);
  });

  test("Leash's prompts show as a collapsed Leash bubble, apart from the user's", async () => {
    const longPrompt = Array.from({ length: 12 }, (_, i) => `Line ${i + 1}: address the review comment.`).join("\n");
    history.replaceState(null, "", "#/session/s1");
    mount({
      sessions: SESSIONS,
      timeline: [
        { type: "user_message", id: "u1", text: longPrompt, source: "pr_fix", ts_ms: 1000 },
        { type: "user_message", id: "u2", text: "my own follow-up", ts_ms: 2000 },
      ],
    });
    const chat = await chatFor("s1");
    const bubble = await vi.waitFor(() => {
      const el = $('[data-timeline="leash_prompt"]', chat);
      expect(el).not.toBeNull();
      return el!;
    });

    expect(bubble.getAttribute("data-prompt-source")).toBe("pr_fix");
    expect($("[data-leash-icon]", bubble)).not.toBeNull();
    expect(bubble.textContent).toContain("Leash");
    expect(bubble.textContent).toContain("PR fix");
    expect($$('[data-timeline="user_message"]', chat)).toHaveLength(1);
    expect($('[data-timeline="user_message"]', chat)!.textContent).toContain("my own follow-up");

    const text = $("[data-leash-prompt-text]", bubble)!;
    const collapsedHeight = text.clientHeight;
    expect(collapsedHeight).toBeGreaterThan(0);
    expect(text.scrollHeight).toBeGreaterThan(collapsedHeight);

    const toggle = $("button[aria-expanded]", bubble)!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    tap(text);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(text.clientHeight).toBeGreaterThan(collapsedHeight);
    expect(text.scrollHeight).toBe(text.clientHeight);

    tap(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  test("an agent message copies its text from the icon below the bubble", async () => {
    const copied: string[] = [];
    history.replaceState(null, "", "#/session/s2");
    mount(
      {
        sessions: SESSIONS,
        timeline: [{ type: "agent_message", id: "m1", text: "**Done.** All tests pass.", ts_ms: 2000 }],
      },
      { copyText: async (text) => void copied.push(text) },
    );
    const chat = await chatFor("s2");
    const copy = await vi.waitFor(() => {
      const el = $('[data-timeline="agent_message"] [data-copy-button]', chat);
      expect(el).not.toBeNull();
      return el as HTMLButtonElement;
    });

    // Icon-only, so the accessible name carries the action.
    expect(copy.getAttribute("aria-label")).toBe("Copy message");
    expect(copy.querySelector('[data-phosphor-icon="copy"]')).not.toBeNull();

    tap(copy);
    await vi.waitFor(() => expect(copied).toEqual(["**Done.** All tests pass."]));
    await vi.waitFor(() => expect(copy.querySelector('[data-phosphor-icon="check"]')).not.toBeNull());
    expect(copy.getAttribute("aria-label")).toBe("Copied");
  });

  test("typing / opens the agent's commands and picking one appends it", async () => {
    const commands: AgentCommandInfo[] = [
      { name: "review", description: "Review changes", input_hint: "branch or PR", kind: "skill" },
      { name: "grill-me", description: "Interview me about the plan", kind: "skill" },
      { name: "goal", description: "Keep working until the objective is met" },
    ];
    history.replaceState(null, "", "#/session/s2");
    mount({
      sessions: SESSIONS.map((s) => (s.id === "s2" ? { ...s, available_commands: commands } : s)),
    });
    const chat = await chatFor("s2");
    const box = $("[data-prompt-input]", chat) as HTMLTextAreaElement;

    typeInto(box, "/");
    const menu = await vi.waitFor(() => {
      const el = $("[data-slash-commands]", chat);
      expect(el).not.toBeNull();
      return el!;
    });
    expect($$("[data-slash-command]", menu).map((el) => el.getAttribute("data-slash-command"))).toEqual([
      "review",
      "grill-me",
      "goal",
    ]);
    expect(menu.textContent).toContain("branch or PR");

    typeInto(box, "/gr");
    expect($$("[data-slash-command]", menu).map((el) => el.getAttribute("data-slash-command"))).toEqual([
      "grill-me",
    ]);

    // Arrow keys move the highlight; Enter inserts without sending.
    typeInto(box, "/");
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    flush();
    expect($('[data-slash-command="grill-me"]', menu)?.getAttribute("aria-selected")).toBe("true");
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    flush();
    await vi.waitFor(() => expect(box.value).toBe("/grill-me "));
    expect($("[data-slash-commands]", chat)).toBeNull();
    expect(sent("POST", "/api/sessions/s2/prompt")).toHaveLength(0);

    // A click also only appends the command.
    typeInto(box, "/re");
    await vi.waitFor(() => expect($('[data-slash-command="review"]', chat)).not.toBeNull());
    tap($('[data-slash-command="review"]', chat)!);
    await vi.waitFor(() => expect(box.value).toBe("/review "));
    expect(sent("POST", "/api/sessions/s2/prompt")).toHaveLength(0);

    // Skills stay where they are, so several can be mentioned in one draft.
    typeInto(box, "explain this /re");
    await vi.waitFor(() => expect($('[data-slash-command="review"]', chat)).not.toBeNull());
    expect($("[data-slash-commands]", chat)?.textContent).not.toContain("Skills insert here");
    tap($('[data-slash-command="review"]', chat)!);
    await vi.waitFor(() => expect(box.value).toBe("explain this /review "));

    typeInto(box, "explain this /review and /gr");
    await vi.waitFor(() => expect($('[data-slash-command="grill-me"]', chat)).not.toBeNull());
    tap($('[data-slash-command="grill-me"]', chat)!);
    await vi.waitFor(() => expect(box.value).toBe("explain this /review and /grill-me "));
    expect(sent("POST", "/api/sessions/s2/prompt")).toHaveLength(0);

    // Commands still move to the start because ACP only runs them there.
    typeInto(box, "explain this /go");
    await vi.waitFor(() => expect($('[data-slash-command="goal"]', chat)).not.toBeNull());
    tap($('[data-slash-command="goal"]', chat)!);
    await vi.waitFor(() => expect(box.value).toBe("/goal explain this "));
    expect(sent("POST", "/api/sessions/s2/prompt")).toHaveLength(0);
  });

  test("known commands and skills render as inline code in message bubbles", async () => {
    const commands: AgentCommandInfo[] = [
      { name: "grilling", description: "Grill a plan", kind: "skill" },
      { name: "feature-sliced-design", description: "Apply FSD", kind: "skill" },
      { name: "review", description: "Review changes" },
    ];
    history.replaceState(null, "", "#/session/s2");
    mount({
      sessions: SESSIONS.map((s) => (s.id === "s2" ? { ...s, available_commands: commands } : s)),
      timeline: [
        {
          type: "user_message",
          id: "u1",
          text: "Test /grilling and /feature-sliced-design, not /tmp/x.",
          ts_ms: 1,
        },
        { type: "agent_message", id: "m1", text: "Ran `/grilling`; next /review.", ts_ms: 2 },
      ],
    });
    const chat = await chatFor("s2");
    await vi.waitFor(() => expect($('[data-timeline="agent_message"]', chat)).not.toBeNull());

    expect($$("[data-command-mention]", chat).map((el) => el.getAttribute("data-command-mention"))).toEqual([
      "/grilling",
      "/feature-sliced-design",
      "/review",
    ]);
    expect($('[data-command-mention="/tmp/x"]', chat)).toBeNull();
    expect($('[data-timeline="user_message"] [data-command-mention="/grilling"]', chat)).not.toBeNull();
    expect($('[data-timeline="agent_message"] [data-command-mention="/review"]', chat)).not.toBeNull();
    expect($('[data-timeline="agent_message"] code', chat)?.textContent).toBe("/grilling");
  });

  test("typing / starts a restored session to load its commands", async () => {
    const commands = [{ name: "review", description: "Review changes" }];
    history.replaceState(null, "", "#/session/s2");
    mount({
      sessions: SESSIONS,
      handle: (req) =>
        req.method === "POST" && req.path === "/api/sessions/s2/commands/refresh"
          ? { ...SESSIONS.find((s) => s.id === "s2")!, available_commands: commands }
          : undefined,
    });
    const chat = await chatFor("s2");
    typeInto($("[data-prompt-input]", chat) as HTMLTextAreaElement, "/");
    await vi.waitFor(() => expect($('[data-slash-command="review"]', chat)).not.toBeNull());
    expect(sent("POST", "/api/sessions/s2/commands/refresh")).toHaveLength(1);
  });

  test("typing / explains when the agent announced no commands", async () => {
    history.replaceState(null, "", "#/session/s2");
    mount({
      sessions: SESSIONS,
      handle: (req) =>
        req.method === "POST" && req.path === "/api/sessions/s2/commands/refresh"
          ? SESSIONS.find((s) => s.id === "s2")!
          : undefined,
    });
    const chat = await chatFor("s2");
    typeInto($("[data-prompt-input]", chat) as HTMLTextAreaElement, "/");
    await vi.waitFor(() =>
      expect($("[data-slash-commands]", chat)?.textContent).toContain("hasn't announced any commands"),
    );
  });

  test("queued prompts from Leash are tagged", async () => {
    history.replaceState(null, "", "#/session/s1");
    mount({
      sessions: SESSIONS,
      handle: (req) =>
        req.method === "GET" && req.path === "/api/sessions/s1"
          ? {
              session: SESSIONS.find((s) => s.id === "s1"),
              timeline: [],
              approvals: [],
              queued_prompts: [
                { id: "q1", text: "Run the nightly routine", source: "routine", created_at_ms: 1 },
                { id: "q2", text: "mine", created_at_ms: 2 },
              ],
            }
          : undefined,
    });
    const chat = await chatFor("s1");
    await vi.waitFor(() => expect($('[data-queued-prompt="q1"]', chat)).not.toBeNull());
    const tag = $('[data-queued-prompt="q1"] [data-queued-source]', chat);
    expect(tag?.getAttribute("data-queued-source")).toBe("routine");
    expect(tag?.textContent).toContain("Leash");
    expect(tag?.textContent).toContain("Routine");
    expect($('[data-queued-prompt="q2"] [data-queued-source]', chat)).toBeNull();
  });

  test("Cmd/Ctrl+Enter in the prompt box sends", async () => {
    history.replaceState(null, "", "#/session/s2");
    mount({ sessions: SESSIONS });
    const chat = await chatFor("s2");
    const box = $("[data-prompt-input]", chat) as HTMLTextAreaElement;
    typeInto(box, "hello");
    const apple = isApplePlatform();
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: apple, ctrlKey: !apple, bubbles: true }));
    await vi.waitFor(() => expect(sent("POST", "/api/sessions/s2/prompt")).toHaveLength(1));
    expect((sent("POST", "/api/sessions/s2/prompt")[0]!.body as { text: string }).text).toBe("hello");
  });

  test("a tool call's image attachment opens in the lightbox", async () => {
    const item: TimelineItem = {
      type: "tool_call",
      tool_call_id: "tc-shot",
      title: "browser_take_screenshot",
      kind: "other",
      status: "completed",
      raw_input: { filename: "shot.png" },
      raw_output: null,
      images: [
        {
          data_b64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          mime_type: "image/png",
          name: "shot.png",
        },
      ],
      ts_ms: 1,
    };
    history.replaceState(null, "", "#/session/s2");
    mount({
      sessions: SESSIONS,
      handle: (req) =>
        req.method === "GET" && req.path === "/api/sessions/s2"
          ? {
              session: SESSIONS.find((s) => s.id === "s2"),
              timeline: [item],
              approvals: [],
              queued_prompts: [],
            }
          : undefined,
    });
    const chat = await chatFor("s2");
    const image = await vi.waitFor(() => {
      const el = $('[data-timeline="tool_image"][data-tool-image="tc-shot"] [data-image-attachment]', chat);
      expect(el).not.toBeNull();
      return el!;
    });
    // The image is a message of its own, not part of the tool-call card.
    expect($('[data-tool-call="tc-shot"] [data-image-attachment]', chat)).toBeNull();
    expect(image.querySelector("img")?.getAttribute("src")).toContain("data:image/png;base64,");
    tap(image);
    const lightbox = await vi.waitFor(() => {
      const el = $("[data-image-lightbox]");
      expect(el).not.toBeNull();
      return el!;
    });
    const full = $("img", lightbox) as HTMLImageElement;
    expect(full).not.toBeNull();
    const zoom = () => {
      const match = /scale\(([\d.]+)\)/.exec(full.style.transform);
      return match ? Number(match[1]) : 1;
    };
    const pointerOn = (
      el: Element,
      pointerType: string,
      type: string,
      pointerId: number,
      x: number,
      y: number,
    ) => {
      el.dispatchEvent(
        new PointerEvent(type, {
          pointerId,
          pointerType,
          clientX: x,
          clientY: y,
          bubbles: true,
          cancelable: true,
        }),
      );
      flush();
    };
    const pointer = (type: string, pointerId: number, x: number, y: number) =>
      pointerOn(full, "touch", type, pointerId, x, y);
    const rect = full.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    // Pinch out: 40px between the fingers becomes 120px, so the image zooms 3×.
    pointer("pointerdown", 1, cx - 20, cy);
    pointer("pointerdown", 2, cx + 20, cy);
    pointer("pointermove", 1, cx - 60, cy);
    pointer("pointermove", 2, cx + 60, cy);
    pointer("pointerup", 1, cx - 60, cy);
    pointer("pointerup", 2, cx + 60, cy);
    await vi.waitFor(() => expect(zoom()).toBeGreaterThan(2.5));

    // Double-tap resets, then a second double-tap zooms to 2.5×.
    const tapAt = () => {
      pointer("pointerdown", 1, cx, cy);
      pointer("pointerup", 1, cx, cy);
    };
    tapAt();
    tapAt();
    await vi.waitFor(() => expect(zoom()).toBe(1));
    tapAt();
    tapAt();
    await vi.waitFor(() => expect(zoom()).toBeGreaterThan(2));

    // Desktop wheel zoom works in both viewports.
    full.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -240, clientX: cx, clientY: cy, bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => expect(zoom()).toBeGreaterThan(2.5));

    tap($('button[aria-label="Close image preview"]')!);
    await vi.waitFor(() => expect($("[data-image-lightbox]")).toBeNull());

    // Escape closes the preview too.
    tap(image);
    await vi.waitFor(() => expect($("[data-image-lightbox]")).not.toBeNull());
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    flush();
    await vi.waitFor(() => expect($("[data-image-lightbox]")).toBeNull());

    // A downward touch swipe at 1× closes the preview; a short drag snaps back instead.
    tap(image);
    const swipedLightbox = await vi.waitFor(() => {
      const el = $("[data-image-lightbox]");
      expect(el).not.toBeNull();
      return el!;
    });
    const swipeImg = $("img", swipedLightbox) as HTMLImageElement;
    const swipeRect = swipeImg.getBoundingClientRect();
    const swipeX = swipeRect.left + swipeRect.width / 2;
    const swipeY = swipeRect.top + swipeRect.height / 2;
    const swipe = (type: string, y: number) => pointerOn(swipeImg, "touch", type, 7, swipeX, y);
    swipe("pointerdown", swipeY);
    swipe("pointermove", swipeY + 20);
    swipe("pointerup", swipeY + 20);
    expect($("[data-image-lightbox]")).not.toBeNull();
    swipe("pointerdown", swipeY);
    swipe("pointermove", swipeY + 160);
    swipe("pointerup", swipeY + 160);
    await vi.waitFor(() => expect($("[data-image-lightbox]")).toBeNull());
  });

  test(wide ? "steps expand in place, capped and scrollable" : "steps open in a sheet", async () => {
    const steps: TimelineItem[] = Array.from({ length: 12 }, (_, i) => ({
      type: "tool_call",
      tool_call_id: `tc${i}`,
      title: `Read file ${i}`,
      kind: "read",
      status: "completed",
      raw_input: { path: `src/${i}.ts` },
      raw_output: null,
      ts_ms: 1000 + i,
    }));
    history.replaceState(null, "", "#/session/s2");
    mount({
      sessions: SESSIONS,
      handle: (req) =>
        req.method === "GET" && req.path === "/api/sessions/s2"
          ? {
              session: SESSIONS.find((s) => s.id === "s2"),
              timeline: [
                { type: "agent_thought", id: "th1", text: "Looking around.", ts_ms: 999 },
                ...steps,
                { type: "agent_message", id: "m1", text: "Done.", ts_ms: 2000 },
              ],
              approvals: [],
              queued_prompts: [],
            }
          : undefined,
    });
    const chat = await chatFor("s2");
    const pill = await vi.waitFor(() => {
      const el = $("[data-activity-group]", chat);
      expect(el).not.toBeNull();
      return el!;
    });
    pill.click();
    flush();

    if (wide) {
      const list = await vi.waitFor(() => {
        const el = $("[data-activity-steps]", chat);
        expect(el).not.toBeNull();
        return el!;
      });
      expect($('[role="dialog"]')).toBeNull();
      expect(pill.getAttribute("aria-expanded")).toBe("true");
      // Ten lines of the list's own text, resolved by the browser to pixels.
      const style = getComputedStyle(list);
      const maxHeight = parseFloat(style.maxHeight);
      expect(maxHeight).toBeGreaterThan(0);
      expect(list.getBoundingClientRect().height).toBeLessThanOrEqual(maxHeight + 1);
      expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
      expect(style.overflowY).toBe("auto");

      pill.click();
      flush();
      await vi.waitFor(() => expect($("[data-activity-steps]", chat)).toBeNull());
    } else {
      await vi.waitFor(() => expect($('[role="dialog"]')?.textContent).toContain("Agent steps"));
      expect($("[data-activity-steps]", chat)).toBeNull();
    }
  });

  test("activity groups show a session-style status dot instead of the bark loader", async () => {
    const tool = (id: string, status: string, ts: number): TimelineItem => ({
      type: "tool_call",
      tool_call_id: id,
      title: `Tool ${id}`,
      kind: "read",
      status,
      raw_input: null,
      raw_output: null,
      ts_ms: ts,
    });
    const note = (id: string, ts: number): TimelineItem => ({
      type: "agent_message",
      id,
      text: `Note ${id}`,
      ts_ms: ts,
    });
    history.replaceState(null, "", "#/session/s2");
    mount({
      sessions: SESSIONS,
      handle: (req) =>
        req.method === "GET" && req.path === "/api/sessions/s2"
          ? {
              session: SESSIONS.find((s) => s.id === "s2"),
              timeline: [
                tool("running", "in_progress", 1),
                note("m1", 2),
                tool("failed", "failed", 3),
                note("m2", 4),
                tool("done", "completed", 5),
              ],
              approvals: [],
              queued_prompts: [],
            }
          : undefined,
    });
    const chat = await chatFor("s2");
    await vi.waitFor(() => expect($$("[data-activity-group]", chat)).toHaveLength(3));
    const pills = $$("[data-activity-group]", chat);
    const dot = (pill: HTMLElement) => pill.querySelector<HTMLElement>("[data-activity-status-dot]")!;

    expect(pills.map((pill) => dot(pill).dataset.activityStatus)).toEqual(["running", "error", "idle"]);
    expect(dot(pills[0]!).className).toContain("bg-status-active");
    expect(dot(pills[1]!).className).toContain("bg-status-error");
    expect(dot(pills[2]!).className).toContain("bg-status-idle");
    expect(dot(pills[0]!).getAttribute("aria-label")).toBe("running");
    expect(dot(pills[1]!).getAttribute("aria-label")).toBe("failed");
    expect(dot(pills[2]!).getAttribute("aria-label")).toBe("completed");
    expect(chat.querySelector("[data-activity-group] [data-leash-loader]")).toBeNull();
  });
});

function withOptions(a: PendingApproval, options: PendingApproval["options"], title = a.title): PendingApproval {
  return { ...a, options, title };
}

describe("approvals", () => {
  const offered = withOptions(approval("s1", "r1"), [
    { option_id: "allow-1", name: "Allow once", kind: "allowonce" },
    { option_id: "reject-1", name: "Reject", kind: "rejectonce" },
  ]);
  const allowOnly = withOptions(approval("s2", "r2", 1), [{ option_id: "allow-2", name: "Allow", kind: "allowonce" }]);
  const none = withOptions(approval("s3", "r3", 2), []);

  async function openApprovals(list: PendingApproval[]) {
    history.replaceState(null, "", "#/approvals");
    mount({ sessions: SESSIONS, approvals: list });
    await vi.waitFor(() => expect($$("[data-approval]")).toHaveLength(list.length));
  }

  const resolved = () =>
    requests.filter((r) => r.method === "POST" && /\/approvals\//.test(r.path)).map((r) => [r.path, r.body]);

  test("uses the agent's own reject option instead of adding a Deny", async () => {
    await openApprovals([offered]);
    const card = $('[data-approval="r1"]')!;
    expect(buttons(/./, card).map((b) => b.textContent?.trim())).not.toContain("Deny");

    button("Reject", card).click();
    await vi.waitFor(() => expect(resolved()).toEqual([["/api/sessions/s1/approvals/r1", { option_id: "reject-1" }]]));
    // The card is removed as soon as the daemon accepts the decision, so it can't be answered twice.
    await vi.waitFor(() => expect($('[data-approval="r1"]')).toBeNull());
  });

  test("drops a stale card when the daemon says the request is already gone", async () => {
    history.replaceState(null, "", "#/approvals");
    mount({
      sessions: SESSIONS,
      approvals: [offered],
      handle: (req) =>
        req.method === "POST" && req.path === "/api/sessions/s1/approvals/r1"
          ? new Response(JSON.stringify({ error: "approval request not found: r1" }), {
              status: 400,
              headers: { "Content-Type": "application/json" },
            })
          : undefined,
    });
    await vi.waitFor(() => expect($('[data-approval="r1"]')).not.toBeNull());
    button("Reject", $('[data-approval="r1"]')!).click();
    await vi.waitFor(() => expect($('[data-approval="r1"]')).toBeNull());
  });

  test("adds a Deny that cancels when the agent offers no reject option", async () => {
    await openApprovals([allowOnly]);
    const card = $('[data-approval="r2"]')!;
    button("Deny", card).click();
    await vi.waitFor(() => expect(resolved()).toEqual([["/api/sessions/s2/approvals/r2", { option_id: null }]]));
  });

  test("without options it only offers to decline, which cancels the request", async () => {
    await openApprovals([none]);
    const card = $('[data-approval="r3"]')!;
    expect(buttons("Allow", card)).toHaveLength(0);
    button("Deny", card).click();
    await vi.waitFor(() => expect(resolved()).toEqual([["/api/sessions/s3/approvals/r3", { option_id: null }]]));
  });

  test("shows the session's pending approvals inline in its chat", async () => {
    history.replaceState(null, "", "#/session/s1");
    mount({ sessions: SESSIONS, approvals: [offered] });
    const chat = await chatFor("s1");
    await vi.waitFor(() => expect($('[data-approval="r1"]', chat)).not.toBeNull());
    button("Allow once", chat).click();
    await vi.waitFor(() => expect(resolved()).toEqual([["/api/sessions/s1/approvals/r1", { option_id: "allow-1" }]]));
  });

  test("Open chat goes to the session", async () => {
    await openApprovals([offered]);
    button(/Open chat/, $('[data-approval="r1"]')!).click();
    await chatFor("s1");
    expect(location.hash).toBe("#/session/s1");
  });
});

describe("questions", () => {
  const twoQuestions: PendingElicitation = {
    request_id: "q1",
    session_id: "s1",
    message: "Questions",
    requested_schema: {
      type: "object",
      properties: {
        q0: {
          type: "string",
          title: "Color",
          description: "Which color should the test banner use?",
          oneOf: [
            { const: "Red", title: "Red", description: "Use red." },
            { const: "Blue", title: "Blue", description: "Use blue." },
          ],
        },
        q0_custom: { type: "string", title: "Color (other)" },
        q1: {
          type: "array",
          title: "Toppings",
          description: "Which toppings should the test pizza include?",
          items: {
            anyOf: [
              { const: "Cheese", title: "Cheese" },
              { const: "Olives", title: "Olives" },
              { const: "Mushrooms", title: "Mushrooms" },
            ],
          },
        },
        q1_custom: { type: "string", title: "Toppings (other)" },
      },
      required: [],
    },
    created_at_ms: 0,
  };

  async function openQuestions(list: PendingElicitation[]) {
    history.replaceState(null, "", "#/approvals");
    mount({ sessions: SESSIONS, elicitations: list });
    await vi.waitFor(() => expect($$("[data-elicitation]")).toHaveLength(list.length));
  }

  const answers = () =>
    requests
      .filter((r) => r.method === "POST" && /\/elicitations\//.test(r.path))
      .map((r) => [r.path, r.body]);

  function labelWith(text: string, root: ParentNode): HTMLLabelElement {
    const found = [...root.querySelectorAll("label")].find((l) => (l.textContent ?? "").includes(text));
    if (!found) throw new Error(`no label "${text}"`);
    return found as HTMLLabelElement;
  }

  test("asks one question at a time with radio/checkbox choices, then submits", async () => {
    await openQuestions([twoQuestions]);
    const card = $('[data-elicitation="q1"]')!;
    expect(card.textContent).toContain("Color");
    expect(card.textContent).toContain("1 of 2");
    expect(buttons("Submit", card)).toHaveLength(0);
    expect(button("Previous", card).disabled).toBe(true);
    expect(card.querySelector("select")).toBeNull();
    expect(card.querySelector('input[type="radio"]')).not.toBeNull();

    tap(labelWith("Red", card));
    tap(button("Next", card));
    expect(card.textContent).toContain("Toppings");
    expect(card.textContent).toContain("2 of 2");
    expect(card.querySelector('input[type="checkbox"]')).not.toBeNull();
    expect(card.querySelector('textarea[placeholder="Add your own answer (optional)"]')).not.toBeNull();
    expect(buttons("Next", card)).toHaveLength(0);
    expect(button("Submit", card)).not.toBeNull();

    tap(labelWith("Olives", card));
    tap(button("Submit", card));
    await vi.waitFor(() =>
      expect(answers()).toEqual([
        [
          "/api/sessions/s1/elicitations/q1",
          { action: "accept", content: { q0: "Red", q1: ["Olives"] } },
        ],
      ]),
    );
  });

  test("lets you skip with Next and go back with Previous", async () => {
    await openQuestions([twoQuestions]);
    const card = $('[data-elicitation="q1"]')!;
    tap(button("Next", card));
    tap(button("Previous", card));
    expect(card.textContent).toContain("Color");
    tap(button("Next", card));
    tap(button("Submit", card));
    await vi.waitFor(() =>
      expect(answers()).toEqual([
        ["/api/sessions/s1/elicitations/q1", { action: "accept", content: {} }],
      ]),
    );
  });

  test("uses the Other field as a focused multi-line free-text answer", async () => {
    await openQuestions([twoQuestions]);
    const card = $('[data-elicitation="q1"]')!;
    tap(labelWith("Other", card));
    const other = card.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(other).not.toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(other));
    typeInto(other, "Purple\nDeeper");
    tap(button("Next", card));
    tap(button("Submit", card));
    await vi.waitFor(() =>
      expect(answers()).toEqual([
        ["/api/sessions/s1/elicitations/q1", { action: "accept", content: { q0_custom: "Purple\nDeeper" } }],
      ]),
    );
  });

  test("blocks a required answer, and keeps Dismiss on every step", async () => {
    const required: PendingElicitation = {
      ...twoQuestions,
      requested_schema: {
        ...(twoQuestions.requested_schema as Record<string, unknown>),
        required: ["q0"],
      },
    };
    await openQuestions([required]);
    const card = $('[data-elicitation="q1"]')!;
    expect(button("Dismiss", card)).not.toBeNull();
    tap(button("Next", card));
    tap(button("Submit", card));
    expect(answers()).toEqual([]);
    expect(card.textContent).toContain("Answer");
    expect(card.textContent).toContain("Color");

    tap(button("Dismiss", card));
    await vi.waitFor(() =>
      expect(answers()).toEqual([["/api/sessions/s1/elicitations/q1", { action: "cancel", content: null }]]),
    );
  });

  // As claude-agent-acp renders AskUserQuestion.
  const claudeQuestion: PendingElicitation = {
    request_id: "q1",
    session_id: "s1",
    message: "Which database should the service use?",
    requested_schema: {
      type: "object",
      properties: {
        question_0: {
          type: "string",
          title: "Database",
          oneOf: [
            { const: "Postgres", title: "Postgres" },
            { const: "SQLite", title: "SQLite" },
          ],
        },
        question_0_custom: { type: "string", title: "Other" },
      },
    },
    created_at_ms: 0,
  };

  // As codex-acp renders request_user_input.
  const codexQuestion: PendingElicitation = {
    request_id: "q1",
    session_id: "s1",
    message: "Codex needs your input to continue.",
    requested_schema: {
      type: "object",
      properties: {
        env: {
          type: "string",
          title: "Which environment should I deploy to?",
          description: "Environment",
          oneOf: [
            { const: "Staging", title: "Staging" },
            { const: "None of the above", title: "None of the above" },
          ],
          _meta: { codex: { isOther: true, isSecret: false } },
        },
        env_note: {
          type: "string",
          title: "Additional answer or note",
          _meta: { codex: { questionId: "env", role: "user_note", isSecret: false } },
        },
        token: { type: "string", title: "Deploy token", _meta: { codex: { isOther: false, isSecret: true } } },
      },
      required: ["env", "token"],
    },
    created_at_ms: 0,
    expires_at_ms: Date.now() + 90_000,
  };

  test("answers a Claude AskUserQuestion", async () => {
    await openQuestions([claudeQuestion]);
    const card = $('[data-elicitation="q1"]')!;
    expect(card.textContent).toContain("Which database should the service use?");
    expect(card.textContent).not.toContain("1 of");
    tap(labelWith("SQLite", card));
    tap(button("Submit", card));
    await vi.waitFor(() =>
      expect(answers()).toEqual([
        ["/api/sessions/s1/elicitations/q1", { action: "accept", content: { question_0: "SQLite" } }],
      ]),
    );
  });

  test("answers a Codex question with Other, a secret and a countdown", async () => {
    await openQuestions([codexQuestion]);
    const card = $('[data-elicitation="q1"]')!;
    expect(card.textContent).toContain("1 of 2");
    expect(card.textContent).not.toContain("None of the above");
    expect(card.textContent).not.toContain("Additional answer or note");
    expect($("[data-elicitation-countdown]", card)!.textContent).toMatch(/Expires in 1:[0-3]\d/);

    tap(labelWith("Other", card));
    const other = card.querySelector<HTMLTextAreaElement>("textarea")!;
    await vi.waitFor(() => expect(document.activeElement).toBe(other));
    typeInto(other, "Local");
    tap(button("Next", card));
    expect(card.textContent).toContain("Deploy token");
    tap(button("Submit", card));
    expect(answers()).toEqual([]);

    const secret = card.querySelector<HTMLInputElement>('input[type="password"]')!;
    expect(secret).not.toBeNull();
    typeInto(secret, "s3cret");
    tap(button("Submit", card));
    await vi.waitFor(() =>
      expect(answers()).toEqual([
        [
          "/api/sessions/s1/elicitations/q1",
          { action: "accept", content: { env: "None of the above", env_note: "Local", token: "s3cret" } },
        ],
      ]),
    );
  });

  test("replaces the chat composer while a question is pending", async () => {
    history.replaceState(null, "", "#/session/s1");
    mount({ sessions: SESSIONS, elicitations: [twoQuestions] });
    const chat = await vi.waitFor(() => {
      const el = $('[data-session-chat="s1"]');
      expect(el).not.toBeNull();
      return el!;
    });
    await vi.waitFor(() => expect($('[data-elicitation="q1"]', chat)).not.toBeNull());
    expect(chat.querySelector("textarea")).toBeNull();
  });

  test("keeps the questions and answers on the timeline item", async () => {
    const item: TimelineItem = {
      type: "elicitation_request",
      request_id: "q1",
      message: "Questions",
      requested_schema: twoQuestions.requested_schema,
      resolved_action: "accept",
      resolved_content: { q0: "Red", q1: ["Olives"] },
      ts_ms: 0,
    };
    history.replaceState(null, "", "#/session/s1");
    mount({ sessions: SESSIONS, timeline: [item] });
    const chat = await chatFor("s1");
    await vi.waitFor(() => expect($('[data-elicitation-qa="q1"]', chat)).not.toBeNull());
    tap($('[data-elicitation-qa="q1"]', chat)!);
    const shown = await vi.waitFor(() => {
      // Wide screens expand the row in place, like a tool call; narrow ones open a sheet.
      const el = wide
        ? $('[data-elicitation-qa-inline="q1"]', chat)
        : $('[data-overlay="dialog"], [data-overlay="sheet"]');
      expect(el).not.toBeNull();
      return el!;
    });
    if (wide) {
      expect($('[data-overlay="dialog"], [data-overlay="sheet"]')).toBeNull();
      const card = $('[data-elicitation-card="q1"]', chat)!;
      expect(card).not.toBeNull();
      expect(card.contains(shown)).toBe(true);
    }
    await vi.waitFor(() => expect(shown.textContent).toContain("Red"));
    expect(shown.textContent).toContain("Olives");
    expect(shown.textContent).toContain("Color");
    expect(shown.textContent).toContain("Toppings");

    if (wide) {
      tap($('[data-elicitation-qa="q1"]', chat)!);
      await vi.waitFor(() => expect($('[data-elicitation-qa-inline="q1"]', chat)).toBeNull());
    }
  });
});

describe("todo strip", () => {
  const active: SessionTodos = {
    items: [
      { title: "Inspect the code", status: "completed" },
      { title: "Make the change", status: "in_progress" },
      { title: "Run the tests", status: "pending" },
    ],
    total: 3,
    completed: 1,
    current: "Make the change",
    finished: false,
  };

  test("shows the current item and expands the checklist", async () => {
    history.replaceState(null, "", "#/session/s1");
    mount({ sessions: SESSIONS, todos: active });
    const chat = await chatFor("s1");
    const strip = await vi.waitFor(() => {
      const el = $("[data-todo-strip]", chat);
      expect(el).not.toBeNull();
      return el!;
    });
    expect(strip.textContent).toContain("1/3");
    expect(strip.textContent).toContain("Now: Make the change");
    expect($$("[data-todo-item]", strip)).toHaveLength(0);

    tap($("[data-todo-toggle]", strip)!);
    expect($$("[data-todo-item]", strip)).toHaveLength(3);
    expect($('[data-todo-status="in_progress"]', strip)).not.toBeNull();
    expect($('[data-todo-status="pending"]', strip)).not.toBeNull();
  });

  test("keeps a fresh completion visible and marks it done", async () => {
    history.replaceState(null, "", "#/session/s1");
    mount({
      sessions: SESSIONS,
      todos: {
        items: [
          { title: "Inspect the code", status: "completed" },
          { title: "Make the change", status: "completed" },
          { title: "Run the tests", status: "completed" },
        ],
        total: 3,
        completed: 3,
        finished: true,
        completed_at_ms: Date.now(),
      },
    });
    const chat = await chatFor("s1");
    const strip = await vi.waitFor(() => {
      const el = $("[data-todo-strip]", chat);
      expect(el).not.toBeNull();
      return el!;
    });
    expect(strip.textContent).toContain("All tasks done");
    expect(strip.textContent).toContain("3/3");
  });

  test("hides a completion once its five-second window has passed", async () => {
    history.replaceState(null, "", "#/session/s1");
    mount({
      sessions: SESSIONS,
      todos: {
        items: [{ title: "Inspect the code", status: "completed" }],
        total: 1,
        completed: 1,
        finished: true,
        completed_at_ms: Date.now() - 5_001,
      },
    });
    const chat = await chatFor("s1");
    expect($("[data-todo-strip]", chat)).toBeNull();
  });

  test("toasts a finished task list when the chat segment is not visible", async () => {
    if (!wide) return;
    history.replaceState(null, "", "#/session/s1");
    mount({ sessions: SESSIONS });
    const chat = await chatFor("s1");
    const ws = await openStream();
    const notify = () =>
      ws.emit({
        type: "notification",
        event: "todosCompleted",
        title: "Tasks done",
        body: "All 3 tasks done",
        session_id: "s1",
        url: null,
        link: "session/s1",
      });

    notify();
    await new Promise((r) => setTimeout(r, 50));
    expect($("[data-toast]")).toBeNull();

    tap($("[data-chat-actions-trigger]")!);
    const diffBtn = await vi.waitFor(() => {
      const el = $('[data-drawer-action="diff"]');
      expect(el).not.toBeNull();
      return el!;
    });
    tap(diffBtn);
    notify();
    await vi.waitFor(() => expect($("[data-toast]")?.textContent).toContain("Tasks done"));
  });
});

describe("new session", () => {
  test("the overlay creates a session and opens it", async () => {
    const created = session("s9", { title: "Fresh", cwd: "/work/new", agent: "codex", updated_at_ms: 999 });
    mount({
      sessions: SESSIONS,
      catalogs: [
        agentCatalog("claude", { sonnet: ["low", "high"] }),
        agentCatalog("codex", { "gpt-5": ["minimal", "high"], "gpt-5-mini": [] }, { modes: [{ value: "read-only", name: "Read Only" }, { value: "auto", name: "Auto" }], default_mode: "auto" }),
      ],
      handle: (req) => {
        if (req.method === "POST" && req.path === "/api/sessions") return created;
        // The real daemon has the new session; the fake's list does not, so answer its detail too.
        if (req.method === "GET" && req.path === `/api/sessions/${created.id}`) {
          return { session: created, timeline: [], approvals: [], elicitations: [], queued_prompts: [] };
        }
        return undefined;
      },
    });
    await vi.waitFor(() => expect($('[data-session-id="s1"]')).not.toBeNull());

    button("New", $("[data-session-list]")!).click();
    const form = await vi.waitFor(() => {
      const el = $("[data-new-session]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect($(wide ? '[data-overlay="dialog"]' : '[data-overlay="sheet"]')).not.toBeNull();

    expect($('[data-agent="codex"] img[data-agent-icon="codex"]', form)).not.toBeNull();
    // The agent names a session itself; only a room takes a title here.
    expect(form.textContent).not.toContain("Title (optional)");
    // Claude is picked first; its models are offered, then Codex's after switching.
    await vi.waitFor(() => expect(optionValues($("#new-session-model", form))).toEqual(["", "sonnet"]));
    choose($("#new-session-model", form) as HTMLSelectElement, "sonnet");
    tap($('[data-agent="codex"]', form)!);
    expect(optionValues($("#new-session-model", form))).toEqual(["", "gpt-5", "gpt-5-mini"]);
    expect(($("#new-session-model", form) as HTMLSelectElement).value).toBe("");
    choose($("#new-session-model", form) as HTMLSelectElement, "gpt-5");
    expect(optionValues($("#new-session-effort", form))).toEqual(["", "minimal", "high"]);
    choose($("#new-session-effort", form) as HTMLSelectElement, "high");
    // A model without levels hides effort and drops the one picked.
    choose($("#new-session-model", form) as HTMLSelectElement, "gpt-5-mini");
    expect($("#new-session-effort", form)).toBeNull();
    choose($("#new-session-model", form) as HTMLSelectElement, "gpt-5");
    expect(($("#new-session-effort", form) as HTMLSelectElement).value).toBe("");
    choose($("#new-session-effort", form) as HTMLSelectElement, "high");
    choose($("#new-session-mode", form) as HTMLSelectElement, "read-only");
    typeInto($("#new-session-cwd", form) as HTMLInputElement, "/work/new");
    button("Start ACP session").click();

    await vi.waitFor(() => expect(sent("POST", "/api/sessions")).toHaveLength(1));
    expect(sent("POST", "/api/sessions")[0]!.body).toMatchObject({
      agent: "codex",
      cwd: "/work/new",
      model: "gpt-5",
      effort: "high",
      mode: "read-only",
      runtime_kind: "acp",
    });
    expect(sent("POST", "/api/sessions")[0]!.body).not.toHaveProperty("title");
    await chatFor("s9");
    expect(location.hash).toBe("#/session/s9");
    await vi.waitFor(() => expect($("[data-new-session]")).toBeNull());
  });

  test("each agent starts from its configured model and effort defaults", async () => {
    mount({
      sessions: SESSIONS,
      catalogs: [
        agentCatalog("claude", { sonnet: ["low", "high"] }),
        agentCatalog("codex", { "gpt-5": ["minimal", "high"] }),
      ],
      handle: (req) =>
        req.method === "GET" && req.path === "/api/config"
          ? {
              agents: {
                claude: { command: "claude", args: [], model: "sonnet", effort: "high" },
                codex: { command: "codex", args: [], model: "gpt-5", effort: "minimal" },
              },
            }
          : undefined,
    });
    await vi.waitFor(() => expect($('[data-session-id="s1"]')).not.toBeNull());
    button("New", $("[data-session-list]")!).click();
    const form = await vi.waitFor(() => {
      const el = $("[data-new-session]");
      expect(el).not.toBeNull();
      return el!;
    });

    await vi.waitFor(() => expect(($("#new-session-model", form) as HTMLSelectElement).value).toBe("sonnet"));
    expect(($("#new-session-effort", form) as HTMLSelectElement).value).toBe("high");

    tap($('[data-agent="codex"]', form)!);
    expect(($("#new-session-model", form) as HTMLSelectElement).value).toBe("gpt-5");
    expect(($("#new-session-effort", form) as HTMLSelectElement).value).toBe("minimal");
  });

  test("the configured default agent is preselected", async () => {
    mount({
      sessions: SESSIONS,
      catalogs: [agentCatalog("codex", { "gpt-5": ["minimal"] })],
      handle: (req) =>
        req.method === "GET" && req.path === "/api/config"
          ? {
              defaultAgent: "codex",
              agents: { codex: { command: "codex", args: [], model: "gpt-5", effort: "minimal" } },
            }
          : undefined,
    });
    await vi.waitFor(() => expect($('[data-session-id="s1"]')).not.toBeNull());
    button("New", $("[data-session-list]")!).click();
    const form = await vi.waitFor(() => {
      const el = $("[data-new-session]");
      expect(el).not.toBeNull();
      return el!;
    });
    await vi.waitFor(() => expect($('[data-agent="codex"]', form)?.getAttribute("aria-pressed")).toBe("true"));
    expect(($("#new-session-model", form) as HTMLSelectElement).value).toBe("gpt-5");
    expect(($("#new-session-effort", form) as HTMLSelectElement).value).toBe("minimal");
  });

  test("only ready agents are offered", async () => {
    mount({
      sessions: SESSIONS,
      handle: (req) => {
        if (req.method === "GET" && req.path === "/api/status") {
          return {
            ...fakeStatus(PROTOCOL_VERSION),
            available_agents: [
              { agent: "claude", command: "claude", available: false, acp_supported: true },
              { agent: "codex", command: "codex", available: true, acp_supported: true },
              { agent: "agy", command: "agy", available: false, acp_supported: true },
              { agent: "opencode", command: "opencode", available: true, acp_supported: true },
            ],
          };
        }
        // The configured default isn't ready, so the form should fall back to the first ready one.
        if (req.method === "GET" && req.path === "/api/config") return { defaultAgent: "claude" };
        return undefined;
      },
    });
    await vi.waitFor(() => expect($('[data-session-id="s1"]')).not.toBeNull());
    button("New", $("[data-session-list]")!).click();
    const form = await vi.waitFor(() => {
      const el = $("[data-new-session]");
      expect(el).not.toBeNull();
      return el!;
    });
    await vi.waitFor(() =>
      expect($$('[data-agent]', form).map((el) => el.dataset.agent)).toEqual(["codex", "opencode"]),
    );
    expect($('[data-agent="codex"]', form)!.getAttribute("aria-pressed")).toBe("true");
  });

  test("with no ready agents, says where to configure one", async () => {
    mount({
      sessions: SESSIONS,
      handle: (req) =>
        req.method === "GET" && req.path === "/api/status"
          ? {
              ...fakeStatus(PROTOCOL_VERSION),
              available_agents: [
                { agent: "claude", command: "claude", available: false, acp_supported: true },
                { agent: "codex", command: "codex", available: false, acp_supported: true },
                { agent: "agy", command: "agy", available: false, acp_supported: true },
                { agent: "opencode", command: "opencode", available: false, acp_supported: true },
              ],
            }
          : undefined,
    });
    await vi.waitFor(() => expect($('[data-session-id="s1"]')).not.toBeNull());
    button("New", $("[data-session-list]")!).click();
    const form = await vi.waitFor(() => {
      const el = $("[data-new-session]");
      expect(el).not.toBeNull();
      return el!;
    });
    await vi.waitFor(() => expect(form.textContent).toContain("No agents are ready"));
    expect(button("Start ACP session").disabled).toBe(true);
  });

  test("starts from the last hand-started ACP session", async () => {
    const previous = session("s8", {
      title: "Previous manual",
      cwd: "/work/previous",
      agent: "codex",
      runtime_kind: "acp",
      manual: true,
      model: "gpt-5",
      effort: "high",
      mode: "auto",
      created_at_ms: 200,
    });
    const automated = session("s10", {
      title: "Newer PR session",
      cwd: "/work/pr",
      agent: "claude",
      runtime_kind: "acp",
      manual: false,
      model: "sonnet",
      effort: "low",
      mode: "plan",
      created_at_ms: 300,
    });
    const roomBot = session("s11", {
      title: "Room (@arch)",
      cwd: "/work/room",
      agent: "agy",
      runtime_kind: "acp",
      manual: true,
      model: "gemini-3-pro",
      effort: "high",
      mode: "plan",
      created_at_ms: 400,
    });
    const created = session("s9", {
      title: "Fresh",
      cwd: "/work/new",
      agent: "codex",
      runtime_kind: "acp",
      manual: true,
      model: "gpt-5",
      effort: "high",
      mode: "auto",
    });
    mount({
      sessions: [...SESSIONS, previous, automated, roomBot],
      catalogs: [
        agentCatalog("codex", { "gpt-5": ["minimal", "high"] }, { modes: [{ value: "auto", name: "Auto" }], default_mode: "auto" }),
        agentCatalog("claude", { sonnet: ["low", "high"] }),
      ],
      handle: (req) => {
        if (req.method === "GET" && req.path === "/api/rooms") {
          return [room("r1", { members: [{ session_id: roomBot.id } as RoomMemberSummary] })];
        }
        if (req.method === "POST" && req.path === "/api/sessions") return created;
        if (req.method === "GET" && req.path === `/api/sessions/${created.id}`) {
          return { session: created, timeline: [], approvals: [], elicitations: [], queued_prompts: [] };
        }
        return undefined;
      },
    });
    await vi.waitFor(() => expect($('[data-session-id="s1"]')).not.toBeNull());
    button("New", $("[data-session-list]")!).click();
    const form = await vi.waitFor(() => {
      const el = $("[data-new-session]");
      expect(el).not.toBeNull();
      return el!;
    });

    const pill = await vi.waitFor(() => {
      const el = $('[data-preset="last"]', form);
      expect(el).not.toBeNull();
      return el!;
    });
    expect(pill.getAttribute("aria-pressed")).toBe("true");
    expect(pill.textContent).toContain("Last used");
    expect(pill.textContent).toContain("GPT-5");
    expect(pill.textContent).toContain("HIGH");
    expect(pill.textContent).toContain("Auto");
    // A quick start hides the full pickers; the form is only behind Custom.
    expect($('[data-agent="codex"]', form)).toBeNull();
    expect($("#new-session-model", form)).toBeNull();

    typeInto($("#new-session-cwd", form) as HTMLInputElement, "/work/new");
    button("Start ACP session").click();
    await vi.waitFor(() => expect(sent("POST", "/api/sessions")).toHaveLength(1));
    expect(sent("POST", "/api/sessions")[0]!.body).toMatchObject({
      agent: "codex",
      cwd: "/work/new",
      model: "gpt-5",
      effort: "high",
      mode: "auto",
      runtime_kind: "acp",
    });
  });

  test("preselects a saved preset matching the last used combination instead of repeating Last used", async () => {
    const previous = session("s8", {
      title: "Previous manual",
      cwd: "/work/previous",
      agent: "codex",
      runtime_kind: "acp",
      manual: true,
      model: "gpt-5",
      effort: "high",
      mode: "auto",
      created_at_ms: 200,
    });
    const created = session("s9", {
      title: "Fresh",
      cwd: "/work/new",
      agent: "codex",
      runtime_kind: "acp",
      manual: true,
      model: "gpt-5",
      effort: "high",
      mode: "auto",
    });
    mount({
      sessions: [...SESSIONS, previous],
      catalogs: [
        agentCatalog("codex", { "gpt-5": ["minimal", "high"] }, { modes: [{ value: "auto", name: "Auto" }], default_mode: "auto" }),
      ],
      handle: (req) => {
        if (req.method === "GET" && req.path === "/api/config") {
          return {
            sessionPresets: [
              { id: "p1", name: "Codex High", agent: "codex", model: "gpt-5", effort: "high", mode: "auto" },
              { id: "p2", name: "Codex Plan", agent: "codex", model: "gpt-5", effort: "high", mode: "plan" },
            ],
          };
        }
        if (req.method === "POST" && req.path === "/api/sessions") return created;
        if (req.method === "GET" && req.path === `/api/sessions/${created.id}`) {
          return { session: created, timeline: [], approvals: [], elicitations: [], queued_prompts: [] };
        }
        return undefined;
      },
    });
    await vi.waitFor(() => expect($('[data-session-id="s1"]')).not.toBeNull());
    button("New", $("[data-session-list]")!).click();
    const form = await vi.waitFor(() => {
      const el = $("[data-new-session]");
      expect(el).not.toBeNull();
      return el!;
    });

    const pill = await vi.waitFor(() => {
      const el = $('[data-preset="p1"]', form);
      expect(el).not.toBeNull();
      return el!;
    });
    await vi.waitFor(() => expect(pill.getAttribute("aria-pressed")).toBe("true"));
    expect($('[data-preset="last"]', form)).toBeNull();
    expect($('[data-preset="p2"]', form)!.getAttribute("aria-pressed")).toBe("false");
    expect($("#new-session-model", form)).toBeNull();

    typeInto($("#new-session-cwd", form) as HTMLInputElement, "/work/new");
    button("Start ACP session").click();
    await vi.waitFor(() => expect(sent("POST", "/api/sessions")).toHaveLength(1));
    expect(sent("POST", "/api/sessions")[0]!.body).toMatchObject({
      agent: "codex",
      cwd: "/work/new",
      model: "gpt-5",
      effort: "high",
      mode: "auto",
      runtime_kind: "acp",
    });
  });

  test("matches a preset's blank default fields against the last used session", async () => {
    const previous = session("s8", {
      title: "Previous manual",
      cwd: "/work/previous",
      agent: "codex",
      runtime_kind: "acp",
      manual: true,
      model: "gpt-5",
      effort: "high",
      mode: "auto",
      created_at_ms: 200,
    });
    mount({
      sessions: [...SESSIONS, previous],
      catalogs: [
        agentCatalog("codex", { "gpt-5": ["minimal", "high"] }, { modes: [{ value: "auto", name: "Auto" }], default_mode: "auto" }),
      ],
      handle: (req) =>
        req.method === "GET" && req.path === "/api/config"
          ? {
              sessionPresets: [
                { id: "p1", name: "Codex", agent: "codex", model: "gpt-5", effort: "high", mode: "" },
              ],
            }
          : undefined,
    });
    await vi.waitFor(() => expect($('[data-session-id="s1"]')).not.toBeNull());
    button("New", $("[data-session-list]")!).click();
    const form = await vi.waitFor(() => {
      const el = $("[data-new-session]");
      expect(el).not.toBeNull();
      return el!;
    });

    const pill = await vi.waitFor(() => {
      const el = $('[data-preset="p1"]', form);
      expect(el).not.toBeNull();
      return el!;
    });
    await vi.waitFor(() => expect(pill.getAttribute("aria-pressed")).toBe("true"));
    expect($('[data-preset="last"]', form)).toBeNull();
    expect($("#new-session-model", form)).toBeNull();
  });

  test("a saved preset starts its agent, model, effort and mode", async () => {
    const cfg = {
      sessionPresets: [
        { id: "p1", name: "Antigravity Plan", agent: "agy", model: "gemini-3-pro", effort: "high", mode: "plan" },
      ],
    };
    const created = session("s9", {
      title: "Fresh",
      cwd: "/work/agy",
      agent: "agy",
      runtime_kind: "acp",
      manual: true,
      model: "gemini-3-pro",
      effort: "high",
      mode: "plan",
    });
    mount({
      sessions: SESSIONS,
      catalogs: [
        agentCatalog("agy", { "gemini-3-pro": ["high"] }, { modes: [{ value: "plan", name: "Plan" }], default_mode: "plan" }),
      ],
      handle: (req) => {
        if (req.method === "GET" && req.path === "/api/config") return cfg;
        if (req.method === "POST" && req.path === "/api/sessions") return created;
        if (req.method === "GET" && req.path === `/api/sessions/${created.id}`) {
          return { session: created, timeline: [], approvals: [], elicitations: [], queued_prompts: [] };
        }
        return undefined;
      },
    });
    await vi.waitFor(() => expect($('[data-session-id="s1"]')).not.toBeNull());
    button("New", $("[data-session-list]")!).click();
    const form = await vi.waitFor(() => {
      const el = $("[data-new-session]");
      expect(el).not.toBeNull();
      return el!;
    });

    const pill = await vi.waitFor(() => {
      const el = $('[data-preset="p1"]', form);
      expect(el).not.toBeNull();
      return el!;
    });
    // With no previous manual session the custom form starts open.
    expect($("#new-session-model", form)).not.toBeNull();
    expect(pill.textContent).toContain("Antigravity Plan");
    expect(pill.textContent).toContain("GEMINI-3-PRO");
    expect(pill.textContent).toContain("HIGH");
    expect(pill.textContent).toContain("Plan");

    tap(pill);
    expect(pill.getAttribute("aria-pressed")).toBe("true");
    expect($("#new-session-model", form)).toBeNull();

    typeInto($("#new-session-cwd", form) as HTMLInputElement, "/work/agy");
    button("Start ACP session").click();
    await vi.waitFor(() => expect(sent("POST", "/api/sessions")).toHaveLength(1));
    expect(sent("POST", "/api/sessions")[0]!.body).toMatchObject({
      agent: "agy",
      cwd: "/work/agy",
      model: "gemini-3-pro",
      effort: "high",
      mode: "plan",
      runtime_kind: "acp",
    });
  });

  test("saves the custom combination as a named preset", async () => {
    const cfg: { sessionPresets: unknown[] } = { sessionPresets: [] };
    mount({
      sessions: SESSIONS,
      catalogs: [agentCatalog("codex", { "gpt-5": ["minimal", "high"] })],
      handle: (req) => {
        if (req.method === "GET" && req.path === "/api/config") return cfg;
        if (req.method === "PUT" && req.path === "/api/config") {
          Object.assign(cfg, req.body);
          return { ok: true };
        }
        return undefined;
      },
    });
    await vi.waitFor(() => expect($('[data-session-id="s1"]')).not.toBeNull());
    button("New", $("[data-session-list]")!).click();
    const form = await vi.waitFor(() => {
      const el = $("[data-new-session]");
      expect(el).not.toBeNull();
      return el!;
    });

    tap($('[data-agent="codex"]', form)!);
    await vi.waitFor(() => expect(optionValues($("#new-session-model", form))).toContain("gpt-5"));
    choose($("#new-session-model", form) as HTMLSelectElement, "gpt-5");
    choose($("#new-session-effort", form) as HTMLSelectElement, "high");
    tap(button("Save as preset", form));

    const nameInput = await vi.waitFor(() => {
      const el = $('input[aria-label="Preset name"]', form) as HTMLInputElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(nameInput.value).toBe("Codex · GPT-5");
    typeInto(nameInput, "My Codex");
    tap(button("Save preset", form));

    await vi.waitFor(() => expect(sent("PUT", "/api/config")).toHaveLength(1));
    const body = sent("PUT", "/api/config")[0]!.body as LeashConfig;
    expect(body.sessionPresets).toMatchObject([
      { name: "My Codex", agent: "codex", model: "gpt-5", effort: "high", mode: "" },
    ]);
    // The new preset is selected, so the pickers give way to its pill.
    await vi.waitFor(() => expect($("#new-session-model", form)).toBeNull());
    expect($$('[data-start-presets] button', form).some((b) => b.textContent?.includes("My Codex"))).toBe(true);
  });

  test("removes a saved preset", async () => {
    const cfg = {
      sessionPresets: [
        { id: "p1", name: "Antigravity Plan", agent: "agy", model: "gemini-3-pro", effort: "high", mode: "plan" },
      ],
    };
    mount({
      sessions: SESSIONS,
      catalogs: [agentCatalog("agy", { "gemini-3-pro": ["high"] }, { modes: [{ value: "plan", name: "Plan" }] })],
      handle: (req) => {
        if (req.method === "GET" && req.path === "/api/config") return cfg;
        if (req.method === "PUT" && req.path === "/api/config") {
          Object.assign(cfg, req.body);
          return { ok: true };
        }
        return undefined;
      },
    });
    await vi.waitFor(() => expect($('[data-session-id="s1"]')).not.toBeNull());
    button("New", $("[data-session-list]")!).click();
    const form = await vi.waitFor(() => {
      const el = $("[data-new-session]");
      expect(el).not.toBeNull();
      return el!;
    });
    const pill = await vi.waitFor(() => {
      const el = $('[data-preset="p1"]', form);
      expect(el).not.toBeNull();
      return el!;
    });
    tap(pill);

    const remove = await vi.waitFor(() => {
      const el = $('[aria-label="Remove preset Antigravity Plan"]', form);
      expect(el).not.toBeNull();
      return el!;
    });
    tap(remove);

    await vi.waitFor(() => expect(sent("PUT", "/api/config")).toHaveLength(1));
    expect((sent("PUT", "/api/config")[0]!.body as LeashConfig).sessionPresets).toEqual([]);
    // Nothing is left to choose, so the form is open again.
    await vi.waitFor(() => expect($('[data-preset="p1"]', form)).toBeNull());
    expect($("#new-session-model", form)).not.toBeNull();
  });

  test("hides last-used and presets whose agent is not ready", async () => {
    mount({
      sessions: [
        ...SESSIONS,
        session("s9", {
          agent: "agy",
          runtime_kind: "acp",
          manual: true,
          model: "gemini-3-pro",
          effort: "high",
          mode: "plan",
          created_at_ms: 500,
        }),
      ],
      handle: (req) => {
        if (req.method === "GET" && req.path === "/api/status") {
          return {
            ...fakeStatus(PROTOCOL_VERSION),
            available_agents: [
              { agent: "agy", command: "agy", available: false, acp_supported: true },
              { agent: "codex", command: "codex", available: true, acp_supported: true },
            ],
          };
        }
        if (req.method === "GET" && req.path === "/api/config") {
          return {
            sessionPresets: [
              { id: "p1", name: "Agy Plan", agent: "agy", model: "gemini-3-pro", effort: "high", mode: "plan" },
            ],
          };
        }
        return undefined;
      },
    });
    await vi.waitFor(() => expect($('[data-session-id="s1"]')).not.toBeNull());
    button("New", $("[data-session-list]")!).click();
    const form = await vi.waitFor(() => {
      const el = $("[data-new-session]");
      expect(el).not.toBeNull();
      return el!;
    });
    await vi.waitFor(() => expect($('[data-agent="codex"]', form)).not.toBeNull());
    expect($('[data-preset="last"]', form)).toBeNull();
    expect($('[data-preset="p1"]', form)).toBeNull();
    expect($("[data-start-presets]", form)).toBeNull();
    // The custom form is the fallback: the only ready agent is picked.
    expect($("#new-session-model", form)).not.toBeNull();
  });

  test("browses folders and picks one for the working directory", async () => {
    mount({
      sessions: SESSIONS,
      handle: (req) => {
        if (req.method === "GET" && req.path === "/api/fs/dirs") {
          const path = req.query.get("path") ?? "~";
          if (path === "~" || path === "/home/dev") {
            return dirListing("/home/dev", [["alpha", true], ["beta"], [".hidden"]]);
          }
          if (path === "/home/dev/alpha") return dirListing("/home/dev/alpha", [["nested"]]);
          if (path === "/home/dev/alpha/nested") return dirListing("/home/dev/alpha/nested", []);
          return new Response(JSON.stringify({ error: `no such folder: ${path}` }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        return undefined;
      },
    });
    await vi.waitFor(() => expect($('[data-session-id="s1"]')).not.toBeNull());
    button("New", $("[data-session-list]")!).click();
    const form = await vi.waitFor(() => {
      const el = $("[data-new-session]");
      expect(el).not.toBeNull();
      return el!;
    });
    // The selected session's cwd can be the default here; start the browser at home.
    typeInto($("#new-session-cwd", form) as HTMLInputElement, "~");
    tap(button("Browse", form));

    const picker = await vi.waitFor(() => {
      const el = $("[data-directory-picker]");
      expect(el).not.toBeNull();
      return el!;
    });
    await vi.waitFor(() => expect($('[data-dir-entry="/home/dev/alpha"]', picker)).not.toBeNull());
    expect($('[data-dir-entry="/home/dev/beta"]', picker)).not.toBeNull();
    expect($('[data-dir-entry="/home/dev/.hidden"]', picker)).toBeNull();

    // Hidden folders arrive from the daemon but stay out of the list until asked for.
    tap($('input[type="checkbox"]', picker)!);
    expect($('[data-dir-entry="/home/dev/.hidden"]', picker)).not.toBeNull();

    tap($('[data-dir-entry="/home/dev/alpha"]', picker)!);
    await vi.waitFor(() =>
      expect(($('input[aria-label="Folder path"]', picker) as HTMLInputElement).value).toBe("/home/dev/alpha"),
    );
    await vi.waitFor(() => expect($('[data-dir-entry="/home/dev/alpha/nested"]', picker)).not.toBeNull());

    // Home is a quick place; the folder list updates with it.
    tap($('[data-dir-quick="/home/dev"]', picker)!);
    await vi.waitFor(() =>
      expect(($('input[aria-label="Folder path"]', picker) as HTMLInputElement).value).toBe("/home/dev"),
    );
    tap($('[data-dir-entry="/home/dev/alpha"]', picker)!);
    await vi.waitFor(() =>
      expect(($('input[aria-label="Folder path"]', picker) as HTMLInputElement).value).toBe("/home/dev/alpha"),
    );

    tap(button("Use this folder"));
    await vi.waitFor(() => expect($("[data-directory-picker]")).toBeNull());
    expect(($("#new-session-cwd", form) as HTMLInputElement).value).toBe("/home/dev/alpha");
  });

  test("creates a folder from the picker", async () => {
    const created: string[] = [];
    mount({
      sessions: SESSIONS,
      handle: (req) => {
        if (req.method === "GET" && req.path === "/api/fs/dirs") {
          const path = req.query.get("path") ?? "~";
          if (path === "~" || path === "/home/dev") return dirListing("/home/dev", [["alpha"]]);
          if (path === "/home/dev/gamma") return dirListing("/home/dev/gamma", []);
          return new Response(JSON.stringify({ error: `no such folder: ${path}` }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (req.method === "POST" && req.path === "/api/fs/dirs") {
          const path = (req.body as { path: string }).path;
          created.push(path);
          return { ok: true, path };
        }
        return undefined;
      },
    });
    await vi.waitFor(() => expect($('[data-session-id="s1"]')).not.toBeNull());
    button("New", $("[data-session-list]")!).click();
    const form = await vi.waitFor(() => {
      const el = $("[data-new-session]");
      expect(el).not.toBeNull();
      return el!;
    });
    // The selected session's cwd can be the default here; start the browser at home.
    typeInto($("#new-session-cwd", form) as HTMLInputElement, "~");
    tap(button("Browse", form));

    const picker = await vi.waitFor(() => {
      const el = $("[data-directory-picker]");
      expect(el).not.toBeNull();
      return el!;
    });
    await vi.waitFor(() => expect($('[data-dir-entry="/home/dev/alpha"]', picker)).not.toBeNull());
    tap(button("New folder", picker));

    const name = await vi.waitFor(() => {
      const el = $('input[aria-label="New folder name"]', picker) as HTMLInputElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    typeInto(name, "gamma");
    tap(button("Create", picker));

    await vi.waitFor(() => expect(created).toEqual(["/home/dev/gamma"]));
    await vi.waitFor(() =>
      expect(($('input[aria-label="Folder path"]', picker) as HTMLInputElement).value).toBe("/home/dev/gamma"),
    );
    expect(picker.textContent).toContain("No folders here");

    tap(button("Use this folder"));
    await vi.waitFor(() => expect($("[data-directory-picker]")).toBeNull());
    expect(($("#new-session-cwd", form) as HTMLInputElement).value).toBe("/home/dev/gamma");
  });
});
