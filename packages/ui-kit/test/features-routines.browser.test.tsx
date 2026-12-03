import { describe, expect, test, vi } from "vitest";
import type { DaemonStatus } from "../src/daemon/generated/protocol";
import { sortRoutines } from "../src/features/routines/RoutinesView";
import { session } from "./fixtures";
import { $, $$, button, detail, expectLayout, find, routineEntry, routineRun, tap, useWorkHarness, wide } from "./helpers-work";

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
});
