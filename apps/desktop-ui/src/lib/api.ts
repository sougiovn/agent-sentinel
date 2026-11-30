import { LOCAL_HOST, createDaemonConnection, type HostTarget } from "@sentinel/ui-kit/daemon";
import { platform } from "../platform";

/**
 * The one set of daemon clients. `<SentinelProviders>` gets this connection, so the views that
 * still import `api` from here share its active host and token.
 */
export const daemon = createDaemonConnection(platform);

export type ActiveHostTarget = HostTarget;
export const LOCAL_HOST_TARGET = LOCAL_HOST;

export const { api, localApi, client: activeClient } = daemon;

export function localDaemonOrigin(): string {
  return daemon.localTarget().baseUrl || window.location.origin;
}
