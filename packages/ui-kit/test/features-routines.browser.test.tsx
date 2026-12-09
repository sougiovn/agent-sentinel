import { describe, expect, test, vi } from "vitest";
import type { DaemonStatus } from "../src/daemon/generated/protocol";
import { sortRoutines } from "../src/features/routines/RoutinesView";
import { session } from "./fixtures";
import { $, $$, button, detail, expectLayout, find, routineEntry, routineItemRow, routineRun, tap, useWorkHarness, wide } from "./helpers-work";

const h = useWorkHarness();

const ROUTINES = [
  routineEntry("standup", { name: "Standup", session_id: "s1", recent_runs: [routineRun("standup", 2, { session_id: "s1" }), routineRun("standup", 1, { manual: true, status: "failed", reason: "agent crashed" })] }),
  routineEntry("broken", { name: "Broken", valid: false, error: "schedule: invalid cron expression", status: "invalid" }),
  routineEntry("audit", { name: "Audit", enabled: false }),
];
const STATUS = { routines: { enabled: true, dir: "/home/me/.config/sentinel/routines", total: 3, invalid: 1, next_run_at: null } } as Partial<DaemonStatus>;

const ids = () => $$("[data-routine-list] [data-routine-id]").map((r) => r.dataset.routineId);
const detailFor = (id: string) => find(`[data-split-detail] [data-routine-detail="${id}"]`);

describe("routine helpers", () => {
  test("puts invalid routines first, then sorts by name", () => {
    expect(sortRoutines(ROUTINES).map((r) => r.id)).toEqual(["broken", "audit", "standup"]);
  });
});

describe("routines view", () => {
  test("lists routines with invalid ones and their errors on top", async () => {
    h.mount({ routines: ROUTINES, status: STATUS }, { hash: "#/routines" });
    await vi.waitFor(() => expect(ids()).toEqual(["broken", "audit", "standup"]));
    const broken = $('[data-routine-id="broken"]')!;
    expect(broken.dataset.routineValid).toBe("false");
    expect(broken.textContent).toContain("invalid cron expression");
    expect($("[data-routine-list] header")!.textContent).toContain("1 invalid");
    expect($('[data-view="routines"]')!.textContent).toContain("1");
  });

  test(wide() ? "selecting a routine shows it beside the list" : "selecting a routine pushes its detail", async () => {
    h.mount({ sessions: [session("s1")], routines: ROUTINES }, { hash: "#/routines" });
    await vi.waitFor(() => expect(ids()).toHaveLength(3));
    tap($('[data-routine-id="standup"]')!);
    const pane = await detailFor("standup");
    expect(location.hash).toBe("#/routines/standup");
    expectLayout("[data-routine-list]");
    expect($$("[data-routine-run]", pane)).toHaveLength(2);
    expect(pane.textContent).toContain("agent crashed");
    expect(pane.textContent).toContain("manual");
    if (!wide()) {
      tap($('button[aria-label="Back"]', pane)!);
      await vi.waitFor(() => expect(detail()).toBeNull());
    }
  });

  test("an invalid routine shows its error and can't run", async () => {
    h.mount({ routines: ROUTINES }, { hash: "#/routines/broken" });
    const pane = await detailFor("broken");
    expect($("[data-routine-error]", pane)!.textContent).toContain("invalid cron expression");
    expect(button("Run now", pane).disabled).toBe(true);
  });

  test("run now starts the routine and links its session", async () => {
    h.mount(
      {
        sessions: [session("s1"), session("s7", { title: "Standup run" })],
        routines: ROUTINES,
        handle: (req) => (req.path === "/api/routines/standup/run" ? { ok: true, session_id: "s7" } : undefined),
      },
      { hash: "#/routines/standup" },
    );
    const pane = await detailFor("standup");
    tap(button("Run now", pane));
    await vi.waitFor(() => expect(h.sent("POST", "/api/routines/standup/run")).toHaveLength(1));
    const notice = await find('[data-notice="success"]', pane);
    tap(await find('[data-session-link="s7"]', notice));
    await find('[data-split-detail] [data-session-chat="s7"]');
    expect(location.hash).toBe("#/session/s7");
  });

  test("a failed run shows the daemon's error", async () => {
    h.mount(
      { routines: ROUTINES, handle: (req) => (req.path === "/api/routines/audit/run" ? { ok: false, error: "routine is disabled" } : undefined) },
      { hash: "#/routines/audit" },
    );
    const pane = await detailFor("audit");
    tap(button("Run now", pane));
    await vi.waitFor(() => expect($('[data-notice="error"]', pane)?.textContent).toContain("routine is disabled"));
  });

  test("check reloads the routines", async () => {
    h.mount({ routines: ROUTINES }, { hash: "#/routines" });
    await vi.waitFor(() => expect(ids()).toHaveLength(3));
    const before = h.sent("GET", "/api/routines").length;
    tap(button("Check"));
    await vi.waitFor(() => expect(h.sent("GET", "/api/routines").length).toBe(before + 1));
  });

  test("scripted routine shows timeout, emits, run logs and tracked items with dismiss", async () => {
    let items = [
      routineItemRow("jira-tickets", "ENG-1", { title: "Fix login", status: "started", session_id: "s1" }),
      routineItemRow("jira-tickets", "ENG-2", { title: "Ship docs", status: "done", session_id: "s1" }),
    ];
    const scripted = () =>
      routineEntry("jira-tickets", {
        name: "Jira Tickets",
        kind: "script",
        schedule: null,
        interval_sec: 600,
        timeout_sec: 90,
        events: ["pr.watched", "pr.merged"],
        emits: [{ name: "ticket.picked", description: "New ticket picked" }],
        items,
        recent_runs: [
          routineRun("jira-tickets", 5, {
            trigger: "interval",
            status: "ok",
            session_ids: ["s1"],
            logs: ["Jira search returned 1 ticket(s)"],
          }),
        ],
      });

    h.mount(
      {
        sessions: [session("s1")],
        handle: (req) => {
          if (req.method === "GET" && req.path === "/api/routines") return [scripted()];
          if (req.method === "POST" && req.path === "/api/routines/jira-tickets/items/ENG-1/dismiss") {
            items = items.map((i) => (i.item_key === "ENG-1" ? { ...i, dismissed: true } : i));
            return { removed: true };
          }
          return undefined;
        },
      },
      { hash: "#/routines/jira-tickets" },
    );

    const pane = await detailFor("jira-tickets");
    expect(pane.textContent).toContain("every 600s");
    expect(pane.textContent).toContain("ticket.picked");
    expect(pane.textContent).toContain("90s");
    expect($("[data-routine-run-logs]", pane)!.textContent).toContain("Jira search returned 1 ticket(s)");
    expect($$("[data-routine-item]", pane).map((el) => el.dataset.routineItem)).toEqual(["ENG-1", "ENG-2"]);

    tap($('[data-routine-item-filter="done"]', pane)!);
    await vi.waitFor(() =>
      expect($$("[data-routine-item]", pane).map((el) => el.dataset.routineItem)).toEqual(["ENG-2"]),
    );

    tap($('[data-routine-item-filter="all"]', pane)!);
    const eng1 = await find('[data-routine-item="ENG-1"]', pane);
    tap(button("Dismiss", eng1));
    await vi.waitFor(() =>
      expect(h.sent("POST", "/api/routines/jira-tickets/items/ENG-1/dismiss")).toHaveLength(1),
    );
  });
});
