import { describe, expect, test } from "vitest";
import type { RemoteHostConfig, RemoteHostStatus } from "../src/daemon/generated/protocol";
import { RemotesHostSwitcher } from "../src/features/remotes/RemotesManager";
import { emptyRemoteDraft, remoteBodyFromDraft } from "../src/features/remotes/useRemoteHosts";
import { FakeWebSocket } from "./fake-daemon";
import { $, button, mountAdmin, sent, tap, typeInto, useAdminTestEnv, waitFor, wide } from "./helpers-admin";

useAdminTestEnv();

const LOCAL = "http://daemon.test";
const REMOTE = "http://remote.test";

function status(extra: Partial<RemoteHostStatus> = {}): RemoteHostStatus {
  return {
    id: "box",
    name: "Box",
    transport: "ssh_tunnel",
    connected: false,
    auto_connect: false,
    ssh_target: "me@box",
    remote_port: 47821,
    has_token: true,
    sessions: 0,
    terminals: 0,
    prs: 0,
    ...extra,
  };
}

const BOX_CONFIG: RemoteHostConfig = {
  id: "box",
  name: "Box",
  transport: "ssh_tunnel",
  sshTarget: "me@box",
  remotePort: 47821,
  token: "secret",
  tokenEnv: null,
  autoConnect: false,
};

function mountRemotes() {
  let remotes = [status()];
  return mountAdmin(() => <RemotesHostSwitcher />, {
    routes: {
      "GET /api/remotes": () => remotes,
      "POST /api/remotes": (req) => {
        const body = req.body as RemoteHostConfig;
        remotes = [
          ...remotes.filter((r) => r.id !== body.id),
          status({
            id: body.id,
            name: body.name,
            transport: body.transport,
            auto_connect: body.autoConnect ?? true,
          }),
        ];
        return remotes.at(-1)!;
      },
      "POST /api/remotes/box/connect": () => {
        remotes = [status({ connected: true, effective_url: REMOTE, local_tunnel_port: 50001 })];
        return remotes[0]!;
      },
      "GET /api/remotes/box/token": { token: "remote-token" },
      "POST /api/remotes/box/disconnect": () => {
        remotes = [status()];
        return { disconnected: true };
      },
      "DELETE /api/remotes/box": () => {
        remotes = [];
        return { removed: true };
      },
      "GET /api/config": { remotes: [BOX_CONFIG] },
    },
  });
}

async function openManager(): Promise<HTMLElement> {
  const trigger = await waitFor(() => {
    const el = $("[data-host]");
    expect(el).not.toBeNull();
    return el!;
  });
  tap(trigger);
  const panel = await waitFor(() => {
    const el = $("[data-remotes-panel]");
    expect(el).not.toBeNull();
    return el!;
  });
  expect(panel.closest(wide() ? '[data-overlay="dialog"]' : '[data-overlay="sheet"]')).not.toBeNull();
  return panel;
}

const remoteCard = () =>
  waitFor(() => {
    const el = $('[data-remote="box"]');
    expect(el).not.toBeNull();
    return el!;
  });

describe("remote hosts", () => {
  test("adds an HTTP host with a token env var through the local daemon", async () => {
    const { requests, calls } = mountRemotes();
    const panel = await openManager();
    tap(button("+ Add host", panel));
    const form = await waitFor(() => {
      const el = $('[data-remote-form="new"]');
      expect(el).not.toBeNull();
      return el!;
    });
    typeInto($('[name="remote-id"]', form) as HTMLInputElement, "studio");
    typeInto($('[name="remote-name"]', form) as HTMLInputElement, "Mac Studio");
    tap($('[data-transport="http"]', form)!);
    // Missing URL is caught before anything is sent.
    tap(button("Add host", form));
    await waitFor(() => expect($("[data-remote-form-error]")?.textContent).toContain("Daemon URL"));
    typeInto($('[name="remote-url"]', form) as HTMLInputElement, "https://studio.ts.net");
    tap($('[data-auth="env"]', form)!);
    typeInto($('[name="remote-token-env"]', form) as HTMLInputElement, "STUDIO_TOKEN");
    tap(button("Add host", form));
    await waitFor(() => expect(sent("POST", "/api/remotes", requests)).toHaveLength(1));
    expect(sent("POST", "/api/remotes", requests)[0]!.body).toEqual({
      id: "studio",
      name: "Mac Studio",
      transport: "http",
      url: "https://studio.ts.net",
      sshTarget: null,
      remotePort: 47821,
      tokenEnv: "STUDIO_TOKEN",
      token: null,
      autoConnect: true,
    });
    expect(calls).toContain(`POST ${LOCAL}/api/remotes`);
    await waitFor(() => expect($('[data-remote="studio"]')).not.toBeNull());
  });

  test("connecting a host streams it concurrently alongside local; disconnecting detaches it", async () => {
    const { calls } = mountRemotes();
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
    FakeWebSocket.instances[0]!.open();
    // With a configured remote host, the status button shows connected/total hosts.
    await waitFor(() => expect($('[data-host="multi"]')?.textContent).toContain("1/2 hosts"));

    const panel = await openManager();
    expect($('[data-remote="local"] [data-connection-badge="full"]', panel)?.textContent).toContain("pid ");
    tap(button("Connect", await remoteCard()));
    await waitFor(() => expect(calls).toContain(`POST ${LOCAL}/api/remotes/box/connect`));
    await waitFor(() => expect(calls).toContain(`GET ${LOCAL}/api/remotes/box/token`));
    // A second WebSocket opens directly to the remote daemon while local stays connected.
    await waitFor(() => expect(FakeWebSocket.instances.some((ws) => ws.url.startsWith("ws://remote.test/"))).toBe(true));
    FakeWebSocket.instances.find((ws) => ws.url.startsWith("ws://remote.test/"))!.open();
    await waitFor(() => expect(calls.some((c) => c.startsWith(`GET ${REMOTE}/api/`))).toBe(true));
    await waitFor(() => expect($('[data-host="multi"]')?.textContent).toContain("2/2 hosts"));

    const card = await remoteCard();
    expect(card.dataset.connected).toBe("true");
    await waitFor(() => expect(button("Disconnect", card).disabled).toBe(false));
    tap(button("Disconnect", card));
    await waitFor(() => expect(calls).toContain(`POST ${LOCAL}/api/remotes/box/disconnect`));
    expect(calls.some((c) => c.includes(`${REMOTE}/api/remotes`))).toBe(false);
    await waitFor(() => expect($('[data-host="multi"]')?.textContent).toContain("1/2 hosts"));
  });

  test("edits a host from its saved config and keeps its token", async () => {
    const { requests, calls } = mountRemotes();
    await openManager();
    tap(button("Edit", await remoteCard()));
    const form = await waitFor(() => {
      const el = $('[data-remote-form="box"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(calls).toContain(`GET ${LOCAL}/api/config`);
    expect(($('[name="remote-id"]', form) as HTMLInputElement).disabled).toBe(true);
    expect(($('[name="remote-ssh"]', form) as HTMLInputElement).value).toBe("me@box");
    expect($('[data-auth="token"]', form)?.getAttribute("aria-pressed")).toBe("true");
    typeInto($('[name="remote-name"]', form) as HTMLInputElement, "Big Box");
    tap(button("Save changes", form));
    await waitFor(() => expect(sent("POST", "/api/remotes", requests)).toHaveLength(1));
    expect(sent("POST", "/api/remotes", requests)[0]!.body).toMatchObject({ id: "box", name: "Big Box", sshTarget: "me@box", token: "secret" });
  });

  test("deletes a host after confirming", async () => {
    const { calls } = mountRemotes();
    await openManager();
    const card = await remoteCard();
    tap(button("Delete", card));
    tap(button("Confirm delete", card));
    await waitFor(() => expect(calls).toContain(`DELETE ${LOCAL}/api/remotes/box`));
    await waitFor(() => expect($('[data-remote="box"]')).toBeNull());
  });
});

describe("remote host drafts", () => {
  test("validate the id, transport fields and auth", () => {
    const d = { ...emptyRemoteDraft(), id: "local", name: "x", sshTarget: "me@x" };
    expect(remoteBodyFromDraft(d, null)).toEqual({ error: '"local" is reserved for the local daemon.' });
    expect(remoteBodyFromDraft({ ...d, id: "bad id" }, null)).toMatchObject({ error: expect.stringContaining("Host ID") });
    expect(remoteBodyFromDraft({ ...d, id: "x", remotePort: "70000" }, null)).toMatchObject({ error: expect.stringContaining("port") });
    expect(remoteBodyFromDraft({ ...d, id: "x", auth: "token" }, null)).toMatchObject({ error: expect.stringContaining("token") });
    expect(remoteBodyFromDraft({ ...d, id: "x" }, null)).toEqual({
      body: {
        id: "x",
        name: "x",
        transport: "ssh_tunnel",
        url: null,
        sshTarget: "me@x",
        remotePort: 47821,
        tokenEnv: null,
        token: null,
        autoConnect: true,
      },
    });
  });
});
