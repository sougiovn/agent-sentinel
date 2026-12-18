import { invoke, isTauri } from "@tauri-apps/api/core";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { getCurrent, onOpenUrl } from "@tauri-apps/plugin-deep-link";
import { openUrl } from "@tauri-apps/plugin-opener";
import { appLinkToHash } from "@sentinel/ui-kit/app/deep-link";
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

// The daemon sends OS notifications as this app; a click opens `sentinel://{route}`, which
// launches or focuses the app (the shell raises the window) and lands here.
function tauriOnNavigate(handler: (url: string, sessionId: string | null) => void): () => void {
  let disposed = false;
  let unlisten: (() => void) | null = null;
  const open = (urls: string[] | null) => {
    if (disposed) return;
    for (const url of urls ?? []) {
      const hash = appLinkToHash(url);
      if (hash) handler(hash, null);
    }
  };
  // The link the app was launched with, when a click started it.
  void getCurrent().then(open, () => {});
  void onOpenUrl(open).then(
    (fn) => (disposed ? fn() : (unlisten = fn)),
    () => {},
  );
  return () => {
    disposed = true;
    unlisten?.();
  };
}

const tauriPlatform: Platform = {
  kind: "desktop",
  sameMachineAsDaemon: true,
  basePath: "",
  localDaemon: tauriLocalDaemon,
  startDaemon: tauriStartDaemon,
  onNavigate: tauriOnNavigate,
  openExternal: (url) => openUrl(url),
  copyText: (text) => writeText(text),
  setTheme: (resolved, preference) =>
    invoke("set_app_theme", { resolved, preference }).then(
      () => {},
      () => {},
    ),
};

// Plain `bun run dev` in a browser: vite proxies /api and /ws to the daemon on the page's origin.
const browserPlatform: Platform = {
  kind: "desktop",
  sameMachineAsDaemon: true,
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
