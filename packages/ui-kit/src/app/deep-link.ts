/**
 * Where a link points inside the app. The daemon's notifications carry a route such as
 * `session/{id}` (`#/session/{id}` in pushes, `sentinel://session/{id}` from the OS); the shell
 * writes `#/{view}` as the user navigates. `/rooms/{id}` is what older daemons sent.
 */
export type DeepLink =
  | { kind: "session"; sessionId: string }
  | { kind: "room"; roomId: string }
  | { kind: "view"; view: string; rest: string[] }
  | { kind: "external"; url: string };

export function parseDeepLink(raw: string | null | undefined): DeepLink | null {
  const input = (raw ?? "").trim();
  if (!input) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input) && !input.includes("#")) return { kind: "external", url: input };

  const hashAt = input.indexOf("#");
  const path = hashAt >= 0 ? input.slice(hashAt + 1) : input;
  const segments = (path.split("?")[0] ?? "").split("/").filter(Boolean);
  const parts = segments.map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });
  const [head, id] = parts;
  if (!head) return null;
  if ((head === "session" || head === "sessions") && id) return { kind: "session", sessionId: id };
  if ((head === "room" || head === "rooms") && id) return { kind: "room", roomId: id };
  return { kind: "view", view: head, rest: parts.slice(1) };
}

const APP_SCHEME = "sentinel:";

/**
 * `sentinel://session/abc` (the desktop app's URL scheme, opened by a clicked OS notification)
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

/** Where a daemon notification (toast) leads: its in-app link, else its session, else its URL. */
export function notificationTarget(n: { link: string | null; sessionId: string | null; url: string | null }): DeepLink | null {
  if (n.link) return parseDeepLink(`#/${n.link.replace(/^[#/]+/, "")}`);
  if (n.sessionId) return { kind: "session", sessionId: n.sessionId };
  return parseDeepLink(n.url);
}

export function viewHash(viewId: string): string {
  return `#/${encodeURIComponent(viewId)}`;
}

export function selectionHash(selection: { kind: "session" | "room"; id: string }): string {
  return `#/${selection.kind}/${encodeURIComponent(selection.id)}`;
}
