/**
 * Where a link points inside the app. The daemon's push notifications use `#/session/{id}`;
 * room notifications use `/rooms/{id}`; the shell writes `#/{view}` as the user navigates.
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

export function viewHash(viewId: string): string {
  return `#/${encodeURIComponent(viewId)}`;
}

export function selectionHash(selection: { kind: "session" | "room"; id: string }): string {
  return `#/${selection.kind}/${encodeURIComponent(selection.id)}`;
}
