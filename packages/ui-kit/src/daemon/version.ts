import { PROTOCOL_VERSION } from "./generated/protocol";
import type { DaemonStatus } from "./generated/protocol";

export { PROTOCOL_VERSION };

export type ProtocolCompatibility =
  | { ok: true }
  | { ok: false; daemon: number | null; ui: number; hint: string };

/**
 * A daemon older than 0.2 sends no `protocol_version`; treat that as incompatible, since it
 * predates the generated protocol.
 */
export function checkProtocol(status: Pick<DaemonStatus, "protocol_version">): ProtocolCompatibility {
  const daemon = typeof status.protocol_version === "number" ? status.protocol_version : null;
  if (daemon === PROTOCOL_VERSION) return { ok: true };
  const hint =
    daemon === null || daemon < PROTOCOL_VERSION
      ? "The daemon is older than this app. Update it and run `sentinel restart`."
      : "This app is older than the daemon. Update or reload the app.";
  return { ok: false, daemon, ui: PROTOCOL_VERSION, hint };
}
