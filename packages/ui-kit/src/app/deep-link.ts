import { isLocalHost, normalizeHostId } from "../daemon/hosts";

/**
 * Where a link points inside the app. The daemon's notifications carry a route such as
 * `session/{id}` (`#/session/{id}` in pushes, `leash://session/{id}` from the OS); the shell
 * writes `#/{view}` as the user navigates. Remote hosts prefix routes with `#/host/{hostId}/...`.
 */
export type DeepLink =
  | { kind: "session"; sessionId: string; hostId?: string }
  | { kind: "room"; roomId: string; hostId?: string }
  | { kind: "view"; view: string; rest: string[]; hostId?: string }
  | { kind: "external"; url: string };

export function parseDeepLink(raw: string | null | undefined): DeepLink | null {
  const input = (raw ?? "").trim();
  if (!input) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input) && !input.includes("#")) return { kind: "external", url: input };

  const hashAt = input.indexOf("#");
  const path = hashAt >= 0 ? input.slice(hashAt + 1) : input;
  const segments = (path.split("?")[0] ?? "").split("/").filter(Boolean);
  const decoded = segments.map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });

  let hostId: string | undefined;
  let parts = decoded;
  if (decoded[0] === "host" && decoded[1]) {
    if (!isLocalHost(decoded[1])) hostId = decoded[1];
    parts = decoded.slice(2);
  }

  const [head, id] = parts;
  if (!head) return null;
  const hostField = hostId ? { hostId } : {};
  if ((head === "session" || head === "sessions") && id) return { kind: "session", sessionId: id, ...hostField };
  if ((head === "room" || head === "rooms") && id) return { kind: "room", roomId: id, ...hostField };
  return { kind: "view", view: head, rest: parts.slice(1), ...hostField };
}

const APP_SCHEME = "leash:";

/**
 * `leash://session/abc` (the desktop app's URL scheme, opened by a clicked OS notification)
 * → `#/session/abc`. Null for any other URL. Segments stay encoded; `parseDeepLink` decodes them.
 */
export function appLinkToHash(raw: string | null | undefined): string | null {
  const input = (raw ?? "").trim();
  if (input.slice(0, APP_SCHEME.length).toLowerCase() !== APP_SCHEME) return null;
  const route = input
    .slice(APP_SCHEME.length)
    .replace(/^\/+/, "")
    .replace(/^#\/?/, "")
    .split(/[?#]/)[0]!
    .replace(/\/+$/, "");
  return route ? `#/${route}` : null;
}

function attachHost(link: DeepLink | null, hostId?: string | null): DeepLink | null {
  if (!link || link.kind === "external") return link;
  if (!hostId || isLocalHost(hostId) || link.hostId) return link;
  return { ...link, hostId: normalizeHostId(hostId) };
}

/** Where a daemon notification (toast) leads: its in-app link, else its session, else its URL. */
export function notificationTarget(n: {
  link: string | null;
  sessionId: string | null;
  url: string | null;
  hostId?: string | null;
}): DeepLink | null {
  if (n.link) return attachHost(parseDeepLink(`#/${n.link.replace(/^[#/]+/, "")}`), n.hostId);
  if (n.sessionId) return attachHost({ kind: "session", sessionId: n.sessionId }, n.hostId);
  return attachHost(parseDeepLink(n.url), n.hostId);
}

export function viewHash(viewId: string): string {
  return `#/${encodeURIComponent(viewId)}`;
}

export function selectionHash(selection: { kind: "session" | "room"; id: string; hostId?: string }): string {
  const prefix = selection.hostId && !isLocalHost(selection.hostId)
    ? `#/host/${encodeURIComponent(selection.hostId)}`
    : "#";
  return `${prefix}/${selection.kind}/${encodeURIComponent(selection.id)}`;
}
