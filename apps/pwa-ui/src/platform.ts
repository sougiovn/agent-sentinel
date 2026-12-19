import type { Platform } from "@leash/ui-kit/platform";
import { webPush } from "./lib/push";
import { applyPwaThemeAssets, persistThemeForServiceWorker } from "./lib/pwa-theme";

function normalizeBase(raw: string | undefined): string {
  const trimmed = (raw ?? "/").trim();
  if (!trimmed || trimmed === "/") return "/";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.endsWith("/") ? withLeading : `${withLeading}/`;
}

/** Where the daemon serves the PWA (`/` or e.g. `/apps/leash/`); its API is relative to it. */
export const APP_BASE = normalizeBase(import.meta.env.BASE_URL);

const TOKEN_STORAGE_KEY = "leash_pwa_token";

// A pairing link carries ?token=; keep it and strip it from the URL bar.
function captureTokenFromQuery(): void {
  try {
    const url = new URL(window.location.href);
    const token = url.searchParams.get("token")?.trim();
    if (token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
      url.searchParams.delete("token");
      window.history.replaceState({}, "", url.toString());
    }
  } catch {
    // storage or history can be unavailable in restricted contexts
  }
}

captureTokenFromQuery();

function storedToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY)?.trim() || null;
  } catch {
    return null;
  }
}

export const platform: Platform = {
  kind: "pwa",
  basePath: APP_BASE,
  // The daemon that serves the page.
  localDaemon: async () => ({ baseUrl: "", token: storedToken() }),
  setToken(token) {
    try {
      const trimmed = token?.trim();
      if (trimmed) localStorage.setItem(TOKEN_STORAGE_KEY, trimmed);
      else localStorage.removeItem(TOKEN_STORAGE_KEY);
    } catch {
      // storage can be unavailable in restricted contexts
    }
  },
  setTheme(resolved) {
    applyPwaThemeAssets(resolved, { base: APP_BASE });
    void persistThemeForServiceWorker(resolved);
  },
  async openExternal(url) {
    window.open(url, "_blank", "noopener");
  },
  copyText: (text) => navigator.clipboard.writeText(text),
  // sw.js posts this when a push notification is tapped while the app is open.
  onNavigate(handler) {
    const sw = navigator.serviceWorker;
    if (!sw) return () => {};
    const onMessage = (ev: MessageEvent) => {
      const data = ev.data as { type?: string; url?: string; session_id?: string | null } | null;
      if (data?.type === "leash:navigate") handler(data.url ?? "", data.session_id ?? null);
    };
    sw.addEventListener("message", onMessage);
    return () => sw.removeEventListener("message", onMessage);
  },
  push: webPush(APP_BASE),
};
