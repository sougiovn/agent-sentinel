import { describe, expect, test, vi } from "vitest";
import type { TailscaleStatus } from "../src/daemon/generated/protocol";
import { SettingsView } from "../src/features/settings/SettingsView";
import { FakeWebSocket } from "./fake-daemon";
import { $, button, mountAdmin, tap, typeInto, useAdminTestEnv, waitFor } from "./helpers-admin";

useAdminTestEnv();

describe("Tailscale opt-in sidecar plugin settings", () => {
  test("installs plugin, requires user hostname, handles OAuth login transition, shows QR, and uninstalls", async () => {
    const openedUrls: string[] = [];
    let liveTailscale: TailscaleStatus | null = null;

    const mounted = mountAdmin(() => <SettingsView initialGroup="device" />, {
      platform: {
        openExternal: vi.fn(async (url: string) => {
          openedUrls.push(url);
        }),
      },
      routes: {
        "GET /api/tailscale": () => {
          if (liveTailscale) return liveTailscale;
          return undefined;
        },
      },
    });

    const card = () => $('[data-settings-card="tailscale-plugin"]')!;

    // 1. Starts uninstalled; user opts in explicitly.
    await waitFor(() => expect(button("Install Tailscale plugin", card())).toBeDefined());
    tap(button("Install Tailscale plugin", card()));

    await waitFor(() => expect($('input[name="tailscale-hostname"]')).not.toBeNull());
    expect(mounted.calls).toContain("POST http://daemon.test/api/plugins/tailscale/install");

    // 2. Connect stays disabled until the user provides a valid DNS hostname (no auto-generated hostname).
    const connectBtn = () => button("Connect to Tailscale", card());
    const hostInput = () => $('input[name="tailscale-hostname"]') as HTMLInputElement;
    const allowedInput = () => $('input[name="tailscale-allowed-users"]') as HTMLInputElement;

    expect(connectBtn().disabled).toBe(true);
    typeInto(hostInput(), "-bad");
    expect(connectBtn().disabled).toBe(true);

    typeInto(hostInput(), "leash-vps");
    typeInto(allowedInput(), "teammate@github");
    expect(connectBtn().disabled).toBe(false);

    // 3. Interactive connect transitions to NeedsLogin and offers the Tailscale OAuth link.
    tap(connectBtn());
    await waitFor(() => expect($("[data-tailscale-auth-banner]")).not.toBeNull());
    tap(button("Sign in with Tailscale", card()));
    expect(openedUrls).toContain("https://login.tailscale.com/a/fake123");

    // 4. When OAuth completes, the daemon broadcasts `plugins_changed` and the card shows the live URL + QR code.
    liveTailscale = {
      installed: true,
      install_source: "managed",
      binary_path: "/home/dev/.config/leash/plugins/tailscale/leash-plugin-tailscale",
      version: "0.2.0-test",
      enabled: true,
      state: "running",
      hostname: "leash-vps",
      allowed_users: ["teammate@github"],
      fqdn: "leash-vps.tailtest.ts.net",
      url: "https://leash-vps.tailtest.ts.net",
      tailnet_name: "tailtest.ts.net",
      owner_login: "owner@github",
      auth_url: null,
      error: null,
      pwa_ready: true,
    };
    const ws = FakeWebSocket.latest();
    ws?.open();
    ws?.emit({ type: "plugins_changed" });

    await waitFor(() => {
      expect($("[data-tailscale-url]")?.textContent).toBe("https://leash-vps.tailtest.ts.net");
    });

    tap(button("QR code", card()));
    await waitFor(() => expect($("svg[data-tailscale-qr]")).not.toBeNull());

    // 5. Disconnect and uninstall return cleanly to the opt-in uninstalled state.
    liveTailscale = null;
    tap(button("Disconnect", card()));
    await waitFor(() => expect($("[data-tailscale-connected]")).toBeNull());

    tap(button("Uninstall plugin", card()));
    await waitFor(() => expect(button("Install Tailscale plugin", card())).toBeDefined());
    expect(mounted.calls).toContain("DELETE http://daemon.test/api/plugins/tailscale");
  });
});
