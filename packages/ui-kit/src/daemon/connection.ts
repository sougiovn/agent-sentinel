import { createSignal, type Accessor } from "solid-js";
import { createDaemonClient, type DaemonClient, type DaemonTarget } from "./client";
import { createDaemonApi, type DaemonApi } from "./endpoints";
import type { Platform } from "../platform";

/** A daemon the UI can look at: the local one, or a remote host reached through it. */
export interface HostTarget {
  /** "local" or a remote host id. */
  id: string;
  name: string;
  /** "" for the local daemon, or e.g. "http://127.0.0.1:47832". */
  baseUrl: string;
  token: string | null;
}

export const LOCAL_HOST: Readonly<HostTarget> = Object.freeze({
  id: "local",
  name: "Local",
  baseUrl: "",
  token: null,
});

export type DaemonConnectionOptions = Pick<Platform, "localDaemon" | "basePath" | "setToken"> & {
  fetch?: typeof fetch;
};

const REMOTE_METHODS = [
  "listRemotes",
  "upsertRemote",
  "deleteRemote",
  "connectRemote",
  "disconnectRemote",
  "remoteToken",
] as const satisfies ReadonlyArray<keyof DaemonApi>;

export interface DaemonConnection {
  /** The daemon on this machine. It manages remote hosts, so remote-host calls always go here. */
  localClient: DaemonClient;
  localApi: DaemonApi;
  /** The active host: local, or the selected remote. */
  client: DaemonClient;
  /** The active host's API, with remote-host management routed to the local daemon. */
  api: DaemonApi;
  localTarget(): DaemonTarget;
  /** Asks the platform for the local daemon again (the PWA's token can change). */
  resolveLocal(): Promise<DaemonTarget>;
  activeHost: Accessor<HostTarget>;
  setActiveHost(host: HostTarget): void;
  /** Stores a token for the local daemon through the platform and re-resolves it. */
  setToken(token: string | null): Promise<void>;
  /** Fires when the local daemon answers 401. */
  onUnauthorized(listener: () => void): () => void;
}

function normalizeHost(host: HostTarget): HostTarget {
  return {
    id: host.id,
    name: host.name,
    baseUrl: host.baseUrl.replace(/\/+$/, ""),
    token: host.token || null,
  };
}

/**
 * Builds the clients once per app. Apps create it at module scope so code that is not under the
 * provider yet (the existing views' `lib/api.ts`) shares the same clients as `<DaemonProvider>`.
 */
export function createDaemonConnection(options: DaemonConnectionOptions): DaemonConnection {
  let local: DaemonTarget = { baseUrl: "", token: null };
  // Plain copy next to the signal: Solid 2 reads see a write only after the next flush, and a
  // request issued right after `setActiveHost` must already go to the new host.
  let active: HostTarget = { ...LOCAL_HOST };
  const [activeHost, setActiveHostSignal] = createSignal<HostTarget>(active);
  const unauthorized = new Set<() => void>();
  const notifyUnauthorized = () => {
    for (const listener of unauthorized) listener();
  };

  const base = { basePath: options.basePath, fetch: options.fetch };
  const localClient = createDaemonClient(() => local, { ...base, onUnauthorized: notifyUnauthorized });
  const client = createDaemonClient(
    () => (active.baseUrl ? { baseUrl: active.baseUrl, token: active.token } : local),
    {
      ...base,
      onUnauthorized: () => {
        if (!active.baseUrl) notifyUnauthorized();
      },
    },
  );
  const localApi = createDaemonApi(localClient);
  const api: DaemonApi = { ...createDaemonApi(client) };
  for (const name of REMOTE_METHODS) {
    (api as Record<string, unknown>)[name] = localApi[name];
  }

  const resolveLocal = async () => {
    local = await options.localDaemon();
    return local;
  };

  return {
    localClient,
    localApi,
    client,
    api,
    localTarget: () => local,
    resolveLocal,
    activeHost,
    setActiveHost(host) {
      active = normalizeHost(host);
      setActiveHostSignal(active);
    },
    async setToken(token) {
      options.setToken?.(token);
      await resolveLocal();
    },
    onUnauthorized(listener) {
      unauthorized.add(listener);
      return () => unauthorized.delete(listener);
    },
  };
}
