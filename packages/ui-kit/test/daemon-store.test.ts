import { describe, expect, test } from "vitest";
import { flush } from "solid-js";
import { createDaemonStore } from "../src/daemon/store";
import type { SessionDetail } from "../src/daemon/generated/protocol";
import { createDaemonConnection } from "../src/daemon/connection";
import { fakeConnection, fakeNetwork, fakePlatform } from "./fake-daemon";
import { approval, projectSummary, session } from "./fixtures";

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

describe("multi-host daemon store", () => {
  test("aggregates records across local and remote hosts without ID collisions and tags notifications", async () => {
    const net = fakeNetwork();
    net.up("http://local.test", {
      sessions: [session("shared-id", { title: "Local work", cwd: "/work/app" })],
      projects: [projectSummary("p1", { title: "Local Project" })],
      approvals: [approval("shared-id", "req-local", 10)],
    });
    net.up("http://vps.test", {
      sessions: [session("shared-id", { title: "VPS work", cwd: "/work/app" })],
      projects: [projectSummary("p1", { title: "VPS Project" })],
      approvals: [approval("shared-id", "req-vps", 20)],
    });

    const conn = createDaemonConnection({
      basePath: "",
      localDaemon: async () => ({ baseUrl: "http://local.test", token: null }),
      fetch: net.fetch,
    });
    await conn.resolveLocal();

    const notifications: Array<{ title: string; hostId: string; hostName: string }> = [];
    const store = createDaemonStore(conn, {
      onNotification: (n) => notifications.push({ title: n.title, hostId: n.hostId, hostName: n.hostName }),
    });

    store.setRemotes([
      {
        id: "vps",
        name: "Dev VPS",
        transport: "http",
        connected: true,
        auto_connect: true,
        effective_url: "http://vps.test",
        remote_port: 47821,
        has_token: false,
        sessions: 1,
        terminals: 0,
        prs: 0,
      },
    ]);
    store.attachRemoteHost({ id: "vps", name: "Dev VPS", baseUrl: "http://vps.test", token: null });
    await store.refreshAll();
    flush();

    expect(store.hasRemotes()).toBe(true);
    expect(store.hosts().map((h) => h.id)).toEqual(["local", "vps"]);

    // Both hosts' sessions with the exact same ID appear together, properly tagged.
    expect(store.allSessions().map((s) => `${s.hostId}:${s.id}:${s.title}`)).toEqual([
      "local:shared-id:Local work",
      "vps:shared-id:VPS work",
    ]);
    expect(store.allProjects().map((p) => `${p.hostId}:${p.title}`)).toEqual([
      "local:Local Project",
      "vps:VPS Project",
    ]);
    expect(store.approvalCount()).toBe(2);
    expect(store.approvals().map((a) => `${a.hostId}:${a.request_id}`)).toEqual([
      "local:req-local",
      "vps:req-vps",
    ]);

    // Remote notification carries the remote host's id and display name.
    store.applyEvent(
      {
        type: "notification",
        event: "turn_completed",
        title: "Build finished",
        body: "All checks green",
        session_id: "shared-id",
        link: "session/shared-id",
        url: null,
      },
      "vps",
    );
    expect(notifications).toEqual([{ title: "Build finished", hostId: "vps", hostName: "Dev VPS" }]);

    // Detaching removes the remote's records from aggregated views immediately.
    store.detachRemoteHost("vps");
    flush();
    expect(store.allSessions().map((s) => s.hostId)).toEqual(["local"]);
    expect(store.approvalCount()).toBe(1);
  });
});
