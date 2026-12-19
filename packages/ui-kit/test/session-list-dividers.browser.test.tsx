import { describe, expect, test } from "vitest";
import { session } from "./fixtures";
import { $, $$, find, useWorkHarness } from "./helpers-work";

const h = useWorkHarness();

describe("session list row dividers", () => {
  test("renders an inset divider between every pair of rows in a group", async () => {
    h.mount({
      sessions: [
        session("a", { title: "A", cwd: "/work/a", updated_at_ms: 400 }),
        session("b", { title: "B", cwd: "/work/a", updated_at_ms: 300 }),
        session("c", { title: "C", cwd: "/work/a", updated_at_ms: 200 }),
        session("d", { title: "D", cwd: "/work/a", updated_at_ms: 100 }),
      ],
    });
    const group = await find('[data-session-group="/work/a"]');
    const rows = $$("[data-session-id]", group);
    expect(rows.map((r) => r.dataset.sessionId)).toEqual(["a", "b", "c", "d"]);
    expect(rows[0]!.querySelector("[data-row-divider]")).toBeNull();
    expect(rows.slice(1).every((r) => r.querySelector("[data-row-divider]") !== null)).toBe(true);
    expect($$("[data-row-divider]", group)).toHaveLength(3);
    for (const row of rows.slice(1)) {
      expect(row.querySelector("[data-row-divider]")?.className).toContain("inset-x-2.5");
    }
  });
});
