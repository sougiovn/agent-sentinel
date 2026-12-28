import type { DaemonStatus, RemoteTransport } from "./generated/protocol";

export const LOCAL_HOST_ID = "local";
export const LOCAL_HOST_NAME = "Local";

export interface HostRef {
  readonly hostId: string;
  readonly hostName: string;
}

/** A record tagged with the daemon host that owns it. */
export type WithHost<T> = T & HostRef;

export type HostConnectionState =
  | "connecting"
  | "open"
  | "offline"
  | "disconnected"
  | "unauthorized"
  | "error";

export interface HostDescriptor {
  readonly id: string;
  readonly name: string;
  readonly isLocal: boolean;
  readonly transport?: RemoteTransport;
  readonly autoConnect: boolean;
  readonly connectionState: HostConnectionState;
  readonly error: string | null;
  readonly loaded: boolean;
  readonly status: DaemonStatus | null;
  readonly effectiveUrl: string | null;
  readonly sshTarget: string | null;
  readonly remotePort?: number;
  readonly localTunnelPort?: number | null;
  readonly hasToken?: boolean;
}

export function normalizeHostId(hostId?: string | null): string {
  const trimmed = hostId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : LOCAL_HOST_ID;
}

export function isLocalHost(hostId?: string | null): boolean {
  return normalizeHostId(hostId) === LOCAL_HOST_ID;
}

/** Collision-free composite key across hosts for maps, sets and Solid keyed lookups. */
export function hostKey(hostId: string | null | undefined, id: string): string {
  return `${normalizeHostId(hostId)}\0${id}`;
}

export function withHost<T extends object>(item: T, hostId: string, hostName: string): WithHost<T> {
  return { ...item, hostId, hostName };
}
