import { describe, expect, test, vi } from "vitest";
import type { DaemonStatus } from "../src/daemon/generated/protocol";
import { prHash } from "../src/app/route-selection";
import { filterTickets } from "../src/features/tickets/TicketsView";
import { session } from "./fixtures";
import { $, $$, button, detail, expectLayout, find, prEntry, tap, ticketRow, useWorkHarness, wide } from "./helpers-work";

const h = useWorkHarness();

const PR = "github.com/acme/api#12";
const TICKETS = [
  ticketRow("API-1", { summary: "Add retries", pr_id: PR }),
  ticketRow("API-2", { summary: "Shipped", last_status: "done", session_id: "s2" }),
  ticketRow("API-3", { summary: "Gone", dismissed: true }),
];
const SESSIONS = [session("s1", { title: "Retries", updated_at_ms: 2 }), session("s2", { title: "Ship", updated_at_ms: 1 })];
const STATUS = {
  jira: { enabled: true, label: "sentinel", poll_interval_sec: 300, next_poll_at: Date.now() + 120_000, tickets: 2, error: null },
} as Partial<DaemonStatus>;

const keys = () => $$("[data-ticket-list] [data-ticket-key]").map((r) => r.dataset.ticketKey);
const detailFor = (key: string) => find(`[data-split-detail] [data-ticket-detail="${key}"]`);

describe("ticket helpers", () => {
  test("hides dismissed tickets and splits active from done", () => {
    expect(filterTickets(TICKETS, "all").map((t) => t.key)).toEqual(["API-1", "API-2"]);
    expect(filterTickets(TICKETS, "active").map((t) => t.key)).toEqual(["API-1"]);
    expect(filterTickets(TICKETS, "done").map((t) => t.key)).toEqual(["API-2"]);
  });
});

describe("tickets view", () => {
  test("lists tracked tickets with the polling status and filters them", async () => {
    h.mount({ sessions: SESSIONS, tickets: TICKETS, status: STATUS }, { hash: "#/tickets" });
    await vi.waitFor(() => expect(keys()).toEqual(["API-1", "API-2"]));
    expect($("[data-ticket-list] header")!.textContent).toContain("label: sentinel");

    tap($('[data-ticket-filter="done"]')!);
    await vi.waitFor(() => expect(keys()).toEqual(["API-2"]));
    tap($('[data-ticket-filter="active"]')!);
    await vi.waitFor(() => expect(keys()).toEqual(["API-1"]));
  });

  test("shows a polling error", async () => {
    h.mount(
      { tickets: TICKETS, status: { jira: { ...STATUS.jira!, error: "401 from the tracker" } } },
      { hash: "#/tickets" },
    );
    await vi.waitFor(() => expect($('[data-ticket-list] [data-notice="error"]')?.textContent).toContain("401 from the tracker"));
  });

  test("check now polls and reports what it picked up", async () => {
    h.mount(
      { tickets: TICKETS, handle: (req) => (req.path === "/api/tickets/check" ? { tickets: ["API-4"] } : undefined) },
      { hash: "#/tickets" },
    );
    await vi.waitFor(() => expect(keys()).toHaveLength(2));
    const listsBefore = h.sent("GET", "/api/tickets").length;
    tap(button("Check now"));
    await vi.waitFor(() => expect(h.sent("POST", "/api/tickets/check")).toHaveLength(1));
    await vi.waitFor(() => expect($('[data-ticket-list] [data-notice="info"]')?.textContent).toContain("Picked up 1 ticket(s): API-4"));
    await vi.waitFor(() => expect(h.sent("GET", "/api/tickets").length).toBeGreaterThan(listsBefore));
  });

  test(wide() ? "selecting a ticket shows it beside the list" : "selecting a ticket pushes its detail", async () => {
    h.mount({ sessions: SESSIONS, tickets: TICKETS }, { hash: "#/tickets" });
    await vi.waitFor(() => expect(keys()).toHaveLength(2));
    tap($('[data-ticket-key="API-1"]')!);
    const pane = await detailFor("API-1");
    expect(location.hash).toBe("#/tickets/API-1");
    expectLayout("[data-ticket-list]");
    expect(pane.textContent).toContain("Add retries");
    if (!wide()) {
      tap($('button[aria-label="Back"]', pane)!);
      await vi.waitFor(() => expect(detail()).toBeNull());
      expect(location.hash).toBe("#/tickets");
    }
  });

  test("the detail opens the ticket, its session and its PR", async () => {
    h.mount({ sessions: SESSIONS, tickets: TICKETS, prs: [prEntry(PR)] }, { hash: "#/tickets/API-1" });
    const pane = await detailFor("API-1");

    tap([...pane.querySelectorAll("a")].find((a) => a.textContent?.includes("Open ticket"))!);
    expect(h.opened).toEqual(["https://tickets.test/browse/API-1"]);

    tap(await find(`[data-pr-link="${CSS.escape(PR)}"]`, pane));
    await find(`[data-split-detail] [data-pr-detail="${CSS.escape(PR)}"]`);
    expect(location.hash).toBe(prHash(PR));

    location.hash = "#/tickets/API-1";
    tap(await find('[data-session-link="s1"]', await detailFor("API-1")));
    await find('[data-split-detail] [data-session-chat="s1"]');
    expect(location.hash).toBe("#/session/s1");
  });

  test("dismiss posts to the daemon and closes the detail", async () => {
    const data = { tickets: [...TICKETS] };
    h.mount(data, { hash: "#/tickets/API-2" });
    const pane = await detailFor("API-2");
    data.tickets = TICKETS.map((t) => (t.key === "API-2" ? { ...t, dismissed: true } : t));
    tap(button("Dismiss", pane));
    await vi.waitFor(() => expect(h.sent("POST", "/api/tickets/API-2/dismiss")).toHaveLength(1));
    await vi.waitFor(() => expect($("[data-ticket-detail]")).toBeNull());
    expect(location.hash).toBe("#/tickets");
    await vi.waitFor(() => expect(keys()).toEqual(["API-1"]));
  });
});
