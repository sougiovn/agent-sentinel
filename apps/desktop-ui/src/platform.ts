import { invoke, isTauri } from "@tauri-apps/api/core";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { DaemonTarget } from "@sentinel/ui-kit/daemon";
import type { Platform } from "@sentinel/ui-kit/platform";

interface DaemonConnectionInfo {
  url: string;
  ws_url: string;
  token: string | null;
  sentinel_home: string;
  error: string | null;
}

// Inside Tauri the page is served from tauri://localhost, so the shell hands over the daemon's
// loopback URL and token.
async function tauriLocalDaemon(): Promise<DaemonTarget> {
  let info: DaemonConnectionInfo;
  try {
    info = await invoke<DaemonConnectionInfo>("daemon_connection");
  } catch (err) {
    throw new Error(`Could not read the daemon connection from the app: ${String(err)}`);
  }
  if (info.error) throw new Error(info.error);
  return { baseUrl: info.url.replace(/\/+$/, ""), token: info.token };
}

async function tauriStartDaemon(): Promise<void> {
  const info = await invoke<DaemonConnectionInfo>("start_daemon");
  if (info.error) throw new Error(info.error);
}

let notifyAllowed: Promise<boolean> | null = null;

function tauriNotify(title: string, body: string): void {
  notifyAllowed ??= isPermissionGranted()
    .then((granted) => granted || requestPermission().then((p) => p === "granted"))
    .catch(() => false);
  void notifyAllowed.then((ok) => {
    if (ok) sendNotification({ title, body });
  });
}

const tauriPlatform: Platform = {
  kind: "desktop",
  basePath: "",
  localDaemon: tauriLocalDaemon,
  startDaemon: tauriStartDaemon,
  openExternal: (url) => openUrl(url),
  copyText: (text) => writeText(text),
  notify: tauriNotify,
};

// Plain `bun run dev` in a browser: vite proxies /api and /ws to the daemon on the page's origin.
const browserPlatform: Platform = {
  kind: "desktop",
  basePath: "",
  localDaemon: async () => {
    const token =
      new URLSearchParams(window.location.search).get("token") ??
      localStorage.getItem("sentinel_token");
    return { baseUrl: "", token };
  },
  setToken: (token) => {
    if (token) localStorage.setItem("sentinel_token", token);
    else localStorage.removeItem("sentinel_token");
  },
  openExternal: async (url) => void window.open(url, "_blank", "noopener,noreferrer"),
  copyText: (text) => navigator.clipboard.writeText(text),
};

export const platform: Platform = isTauri() ? tauriPlatform : browserPlatform;
