import { LOCAL_HOST, createDaemonConnection, type DaemonTarget, type HostTarget } from "@sentinel/ui-kit/daemon";

function normalizeBase(raw: string | undefined): string {
  const trimmed = (raw ?? "/").trim();
  if (!trimmed || trimmed === "/") return "/";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.endsWith("/") ? withLeading : `${withLeading}/`;
}

export const APP_BASE = normalizeBase(import.meta.env.BASE_URL);

const TOKEN_STORAGE_KEY = "sentinel_pwa_token";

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

export function getLocalToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY)?.trim() || null;
  } catch {
    return null;
  }
}

export function setLocalToken(token: string | null): void {
  try {
    const trimmed = token?.trim();
    if (trimmed) localStorage.setItem(TOKEN_STORAGE_KEY, trimmed);
    else localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // storage can be unavailable in restricted contexts
  }
}

/** The daemon that serves the PWA, with the stored token. */
export async function localDaemonTarget(): Promise<DaemonTarget> {
  return { baseUrl: "", token: getLocalToken() };
}

/**
 * The one set of daemon clients. `<SentinelProviders>` gets this connection, so the views that
 * still import `api` from here share its active host and token. It is built from these options
 * rather than from `platform` because platform.ts and push.ts import this module.
 */
export const daemon = createDaemonConnection({
  basePath: APP_BASE,
  localDaemon: localDaemonTarget,
  setToken: setLocalToken,
});

export type ActiveHostTarget = HostTarget;
export const LOCAL_HOST_TARGET = LOCAL_HOST;

/** The active host's API; remote-host management always goes to the local daemon. */
export const { api } = daemon;

export const wsUrl = daemon.client.wsUrl;
