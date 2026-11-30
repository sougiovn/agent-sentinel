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
 * Builds the clients once per app. Apps create it at module scope so code that is not under the
 * provider yet (the existing views' `lib/api.ts`) shares the same clients as `<DaemonProvider>`.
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
