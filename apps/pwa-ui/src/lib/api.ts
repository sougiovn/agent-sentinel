import {
  createDaemonApi,
  createDaemonClient,
  type DaemonClient,
  type DaemonTarget,
} from "@sentinel/ui-kit/daemon";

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

export interface ActiveHostTarget {
  id: string;
  name: string;
  /** "" for the daemon serving the PWA, otherwise e.g. "http://127.0.0.1:47832". */
  baseUrl: string;
  token: string | null;
}

export const LOCAL_HOST_TARGET: ActiveHostTarget = {
  id: "local",
  name: "Local",
  baseUrl: "",
  token: null,
};

let activeHost: ActiveHostTarget = { ...LOCAL_HOST_TARGET };
let onUnauthorizedCallback: (() => void) | null = null;

export function setOnUnauthorized(cb: (() => void) | null): void {
  onUnauthorizedCallback = cb;
}

export function handleUnauthorized(): void {
  onUnauthorizedCallback?.();
}

export function getActiveHost(): ActiveHostTarget {
  return activeHost;
}

export function setActiveHost(host: ActiveHostTarget): void {
  activeHost = {
    id: host.id,
    name: host.name,
    baseUrl: host.baseUrl.replace(/\/+$/, ""),
    token: host.token || null,
  };
}

export const localTarget = (): DaemonTarget => ({ baseUrl: "", token: getLocalToken() });

const clientOptions = {
  basePath: APP_BASE,
  onUnauthorized: handleUnauthorized,
};

export const localClient: DaemonClient = createDaemonClient(localTarget, clientOptions);

/** The daemon the UI is looking at: local, or the remote host picked in More › Remotes. */
export const activeClient: DaemonClient = createDaemonClient(
  () => (activeHost.baseUrl ? { baseUrl: activeHost.baseUrl, token: activeHost.token } : localTarget()),
  clientOptions,
);

export const localApi = createDaemonApi(localClient);

const activeApi = createDaemonApi(activeClient);

// Remote hosts are managed by the local daemon, whichever host is active.
export const api = {
  ...activeApi,
  listRemotes: localApi.listRemotes,
  upsertRemote: localApi.upsertRemote,
  deleteRemote: localApi.deleteRemote,
  connectRemote: localApi.connectRemote,
  disconnectRemote: localApi.disconnectRemote,
  remoteToken: localApi.remoteToken,
};

export const wsUrl = activeClient.wsUrl;
