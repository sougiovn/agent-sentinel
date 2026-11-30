import { createDaemonApi, createDaemonClient, type DaemonTarget } from "@sentinel/ui-kit/daemon";
import { platform } from "../platform";

export interface ActiveHostTarget {
  /** "local" or a remote host id. */
  id: string;
  name: string;
  /** "" for the local daemon, or e.g. "http://127.0.0.1:47832". */
  baseUrl: string;
  token: string | null;
}

export const LOCAL_HOST_TARGET: ActiveHostTarget = {
  id: "local",
  name: "Local",
  baseUrl: "",
  token: null,
};

let localTarget: DaemonTarget = { baseUrl: "", token: null };
let activeHost: ActiveHostTarget = { ...LOCAL_HOST_TARGET };

/** Resolves the local daemon; rejects with a message for the connection error screen. */
export async function initLocalDaemon(): Promise<void> {
  localTarget = await platform.localDaemon();
}

export function localDaemonOrigin(): string {
  return localTarget.baseUrl || window.location.origin;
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

const clientOptions = { basePath: platform.basePath, onUnauthorized: platform.onUnauthorized };

/** The desktop's own daemon; it manages remote hosts, so remote-host endpoints always go here. */
export const localClient = createDaemonClient(() => localTarget, clientOptions);

export const activeClient = createDaemonClient(
  () => (activeHost.baseUrl ? { baseUrl: activeHost.baseUrl, token: activeHost.token } : localTarget),
  clientOptions,
);

export const localApi = createDaemonApi(localClient);
export const api = createDaemonApi(activeClient);
