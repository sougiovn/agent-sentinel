import { describe, expect, test } from "vitest";
import { createDaemonStore } from "../src/daemon/store";
import type { SessionDetail } from "../src/daemon/generated/protocol";
import { fakeConnection, fakePlatform } from "./fake-daemon";
import { approval, session } from "./fixtures";

describe("daemon store races", () => {
  test("a session detail response can't revive an approval resolved while it was in flight", async () => {
    const conn = fakeConnection(fakePlatform());
    let release!: (detail: SessionDetail) => void;
    const pending = new Promise<SessionDetail>((resolve) => {
      release = resolve;
    });
    (conn.api as unknown as { getSession: (id: string) => Promise<SessionDetail> }).getSession = () =>
      pending;

    const store = createDaemonStore(conn);
    const loading = store.loadSession("s1");
    store.applyEvent({ type: "approval_requested", approval: approval("s1", "r1") });
    store.applyEvent({
      type: "approval_resolved",
      session_id: "s1",
      request_id: "r1",
      option_id: null,
    });

    // The daemon built this detail before the rejection, so it still contains the approval.
    release({
      session: session("s1"),
      timeline: [],
      approvals: [approval("s1", "r1")],
      elicitations: [],
      queued_prompts: [],
      artifacts: [],
    });
    await loading;

    expect(store.state.approvals.s1 ?? []).toEqual([]);
  });
});
