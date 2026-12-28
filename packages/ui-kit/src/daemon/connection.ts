import { createSignal, type Accessor } from "solid-js";
import { createDaemonClient, type DaemonClient, type DaemonTarget } from "./client";
import { createDaemonApi, type DaemonApi } from "./endpoints";
import { LOCAL_HOST_ID, LOCAL_HOST_NAME, isLocalHost, normalizeHostId } from "./hosts";
import type { Platform } from "../platform";

/** A daemon the UI can talk to: the local one, or a remote host reached through it. */
export interface HostTarget {
  /** "local" or a remote host id. */
  id: string;
  name: string;
  /** "" for the local daemon, or e.g. "http://127.0.0.1:47832". */
  baseUrl: string;
  token: string | null;
}

export const LOCAL_HOST: Readonly<HostTarget> = Object.freeze({
  id: LOCAL_HOST_ID,
  name: LOCAL_HOST_NAME,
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

interface RemoteEntry {
  target: HostTarget;
  client: DaemonClient;
  api: DaemonApi;
}

export interface DaemonConnection {
  /** The daemon on this machine. It manages remote hosts, so remote-host calls always go here. */
  localClient: DaemonClient;
  localApi: DaemonApi;
  /** The default client (local daemon, or legacy active host when `setActiveHost` is used). */
  client: DaemonClient;
  /** The default API, with remote-host management always routed to the local daemon. */
  api: DaemonApi;
  localTarget(): DaemonTarget;
  /** Target `{ baseUrl, token }` for any registered host (`"local"` or a remote host id). */
  hostTarget(hostId?: string | null): DaemonTarget;
  /** Client bound to a specific host; falls back to `localClient` for `"local"`. */
  hostClient(hostId?: string | null): DaemonClient;
  /** API bound to a specific host (remote-host management methods still route to `localApi`). */
  hostApi(hostId?: string | null): DaemonApi;
  /** Registers or updates a remote host's HTTP/WS client in the multi-host pool. */
  registerHost(host: HostTarget): DaemonApi;
  /** Removes a remote host from the pool. */
  unregisterHost(hostId: string): void;
  /** Whether `hostId` is currently registered (`"local"` is always true). */
  hasHost(hostId: string): boolean;
  /** All currently registered remote host targets. */
  registeredHosts: Accessor<HostTarget[]>;
  /** Asks the platform for the local daemon again (a restart or a new token changes it). */
  resolveLocal(): Promise<DaemonTarget>;
  activeHost: Accessor<HostTarget>;
  /** Whether requests on `client` go to the local daemon, as of now (no flush needed). */
  isLocal(): boolean;
  setActiveHost(host: HostTarget): void;
  /** Stores a token for the local daemon through the platform and re-resolves it. */
  setToken(token: string | null): Promise<void>;
  /** Fires when a request to the local daemon gets 401 or no answer at all. */
  onLocalFailure(listener: (failure: LocalFailure) => void): () => void;
}

export type LocalFailure = "unauthorized" | "unreachable";

function normalizeHost(host: HostTarget): HostTarget {
  return {
    id: host.id,
    name: host.name,
    baseUrl: host.baseUrl.replace(/\/+$/, ""),
    token: host.token || null,
  };
}

/**
 * Builds the clients once per app. Manages the local daemon plus a pool of direct clients for
 * every connected remote host so views can query and mutate multiple hosts concurrently.
 */
export function createDaemonConnection(options: DaemonConnectionOptions): DaemonConnection {
  let local: DaemonTarget = { baseUrl: "", token: null };
  // Plain copy next to the signal: Solid 2 reads see a write only after the next flush, and a
  // request issued right after `setActiveHost` must already go to the new host.
  let active: HostTarget = { ...LOCAL_HOST };
  const [activeHost, setActiveHostSignal] = createSignal<HostTarget>(active);
  const failureListeners = new Set<(failure: LocalFailure) => void>();
  const notify = (failure: LocalFailure) => {
    for (const listener of failureListeners) listener(failure);
  };
  const isLocal = () => !active.baseUrl;

  const base = { basePath: options.basePath, fetch: options.fetch };
  const localClient = createDaemonClient(() => local, {
    ...base,
    onUnauthorized: () => notify("unauthorized"),
    onUnreachable: () => notify("unreachable"),
  });
  const client = createDaemonClient(
    () => (active.baseUrl ? { baseUrl: active.baseUrl, token: active.token } : local),
    {
      ...base,
      onUnauthorized: () => {
        if (isLocal()) notify("unauthorized");
      },
      onUnreachable: () => {
        if (isLocal()) notify("unreachable");
      },
    },
  );
  const localApi = createDaemonApi(localClient);
  const withLocalRemotes = (targetApi: DaemonApi): DaemonApi => {
    const wrapped: DaemonApi = { ...targetApi };
    for (const name of REMOTE_METHODS) {
      (wrapped as Record<string, unknown>)[name] = localApi[name];
    }
    return wrapped;
  };
  const api: DaemonApi = withLocalRemotes(createDaemonApi(client));

  const remotePool = new Map<string, RemoteEntry>();
  const [registeredVersion, setRegisteredVersion] = createSignal(0);
  const syncRegistered = () => {
    setRegisteredVersion((v) => v + 1);
  };
  const registeredHosts = (): HostTarget[] => {
    registeredVersion();
    return [...remotePool.values()].map((e) => e.target);
  };

  function registerHost(host: HostTarget): DaemonApi {
    const normalized = normalizeHost(host);
    if (isLocalHost(normalized.id)) return localApi;
    const existing = remotePool.get(normalized.id);
    if (existing) {
      existing.target = normalized;
      syncRegistered();
      return existing.api;
    }
    const entry: RemoteEntry = {
      target: normalized,
      client: null as unknown as DaemonClient,
      api: null as unknown as DaemonApi,
    };
    entry.client = createDaemonClient(
      () => ({ baseUrl: entry.target.baseUrl, token: entry.target.token }),
      // Remote hosts always use their full `baseUrl`, never the local PWA's subpath.
      { basePath: "", fetch: options.fetch },
    );
    entry.api = withLocalRemotes(createDaemonApi(entry.client));
    remotePool.set(normalized.id, entry);
    syncRegistered();
    return entry.api;
  }

  function unregisterHost(hostId: string): void {
    const id = normalizeHostId(hostId);
    if (id === LOCAL_HOST_ID) return;
    if (remotePool.delete(id)) syncRegistered();
  }

  function hasHost(hostId: string): boolean {
    const id = normalizeHostId(hostId);
    return id === LOCAL_HOST_ID || remotePool.has(id);
  }

  function hostTarget(hostId?: string | null): DaemonTarget {
    const id = normalizeHostId(hostId);
    if (id === LOCAL_HOST_ID) return local;
    const entry = remotePool.get(id);
    return entry ? { baseUrl: entry.target.baseUrl, token: entry.target.token } : { baseUrl: "", token: null };
  }

  function hostClient(hostId?: string | null): DaemonClient {
    const id = normalizeHostId(hostId);
    if (id === LOCAL_HOST_ID) return localClient;
    const entry = remotePool.get(id);
    if (!entry) throw new Error(`Remote host "${id}" is not connected`);
    return entry.client;
  }

  function hostApi(hostId?: string | null): DaemonApi {
    const id = normalizeHostId(hostId);
    if (id === LOCAL_HOST_ID) return localApi;
    const entry = remotePool.get(id);
    if (!entry) throw new Error(`Remote host "${id}" is not connected`);
    return entry.api;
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
    hostTarget,
    hostClient,
    hostApi,
    registerHost,
    unregisterHost,
    hasHost,
    registeredHosts,
    resolveLocal,
    activeHost,
    isLocal,
    setActiveHost(host) {
      active = normalizeHost(host);
      setActiveHostSignal(active);
    },
    async setToken(token) {
      options.setToken?.(token);
      await resolveLocal();
    },
    onLocalFailure(listener) {
      failureListeners.add(listener);
      return () => failureListeners.delete(listener);
    },
  };
}
