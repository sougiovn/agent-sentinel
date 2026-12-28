import { createContext, createSignal, onCleanup, useContext, type Accessor } from "solid-js";
import { isLocalHost, normalizeHostId } from "../daemon/hosts";
import type { Platform } from "../platform";
import { parseDeepLink, selectionHash, viewHash, type DeepLink } from "./deep-link";

/** Returns true when it handled the link; otherwise the next handler (and then the shell) gets it. */
export type DeepLinkHandler = (link: DeepLink) => boolean;

/** What the sessions view shows next to (or pushed over) its list. */
export type Selection =
  | { kind: "session"; id: string; hostId?: string }
  | { kind: "room"; id: string; hostId?: string };

export function selectionHostId(selection: Selection | null | undefined): string {
  return normalizeHostId(selection?.hostId);
}

export interface Navigation {
  /** The requested view id; the shell falls back to its first view when no view has this id. */
  view: Accessor<string | null>;
  navigate(viewId: string): void;
  /** The open session or room (`#/session/{id}`, `#/host/{hostId}/session/{id}`, …). */
  selection: Accessor<Selection | null>;
  /**
   * Opens a session or room in the sessions view, or goes back to its list with `null`. Opening
   * one from the list adds a history entry, so the system back gesture closes it; `replace`
   * skips that (switching selection, auto-selecting).
   */
  select(selection: Selection | null, options?: { replace?: boolean }): void;
  /** Back from the open session/room: pops its history entry when it added one. */
  back(): void;
  /** Routes a link to the registered handlers, then to the session, room or view it names. */
  open(link: DeepLink | string | null): void;
  /**
   * Registers a handler for links, e.g. to map `#/settings` onto an app's own section. A link
   * the page was opened with is replayed to the first handler that registers.
   */
  onDeepLink(handler: DeepLinkHandler): () => void;
}

const DETAIL_STATE = "detail";

function normalizeSelection(sel: Selection | null): Selection | null {
  if (!sel) return null;
  if (!sel.hostId || isLocalHost(sel.hostId)) return { kind: sel.kind, id: sel.id };
  return { kind: sel.kind, id: sel.id, hostId: sel.hostId };
}

function selectionOf(link: DeepLink | null): Selection | null {
  if (link?.kind === "session") {
    return normalizeSelection({ kind: "session", id: link.sessionId, hostId: link.hostId });
  }
  if (link?.kind === "room") {
    return normalizeSelection({ kind: "room", id: link.roomId, hostId: link.hostId });
  }
  return null;
}

function sameSelection(a: Selection | null, b: Selection | null): boolean {
  return (
    a === b ||
    (a !== null &&
      b !== null &&
      a.kind === b.kind &&
      a.id === b.id &&
      normalizeHostId(a.hostId) === normalizeHostId(b.hostId))
  );
}

function historyState(): { leashNav?: string } | null {
  try {
    return window.history.state as { leashNav?: string } | null;
  } catch {
    return null;
  }
}

function writeHash(hash: string, push = false): void {
  try {
    // replaceState keeps history.state, which the other pushed screens (terminal, list details) use.
    if (push) window.history.pushState({ leashNav: DETAIL_STATE }, "", hash);
    else window.history.replaceState(window.history.state, "", hash);
  } catch {
    // history can be unavailable in restricted contexts
  }
}

export function createNavigation(platform: Pick<Platform, "onNavigate">): Navigation {
  const hasWindow = typeof window !== "undefined";
  const initial = hasWindow ? parseDeepLink(window.location.hash) : null;
  const initialSelection = selectionOf(initial);
  const [view, setView] = createSignal<string | null>(
    initialSelection ? "sessions" : initial?.kind === "view" ? initial.view : null,
  );
  // Writes commit on the next flush, so reads in the same tick go through this copy.
  let current = initialSelection;
  const [selection, setSelection] = createSignal<Selection | null>(initialSelection);
  let currentView = view();
  const handlers = new Set<DeepLinkHandler>();
  let pending: DeepLink | null = initial && !initialSelection ? initial : null;

  const hashFor = (viewId: string) => (viewId === "sessions" && current ? selectionHash(current) : viewHash(viewId));

  const navigate = (viewId: string) => {
    currentView = viewId;
    setView(viewId);
    if (hasWindow) writeHash(hashFor(viewId));
  };

  const apply = (next: Selection | null) => {
    const norm = normalizeSelection(next);
    current = norm;
    setSelection(norm);
    currentView = "sessions";
    setView("sessions");
  };

  const select = (next: Selection | null, options: { replace?: boolean } = {}) => {
    const norm = normalizeSelection(next);
    const prev = current;
    if (sameSelection(prev, norm) && currentView === "sessions") return;
    apply(norm);
    if (hasWindow) writeHash(hashFor("sessions"), Boolean(norm && !prev && !options.replace));
  };

  const back = () => {
    if (hasWindow && current && historyState()?.leashNav === DETAIL_STATE) {
      window.history.back();
      return;
    }
    select(null);
  };

  const open = (input: DeepLink | string | null) => {
    const link = typeof input === "string" ? parseDeepLink(input) : input;
    if (!link) return;
    for (const handler of handlers) if (handler(link)) return;
    switch (link.kind) {
      case "session":
      case "room":
        select(selectionOf(link));
        return;
      case "view":
        if (link.view === "sessions") select(null, { replace: true });
        else navigate(link.view);
        return;
      case "external":
        return;
    }
  };

  // The URL is the source of truth when the user moves through history.
  const syncFromLocation = () => {
    const link = parseDeepLink(window.location.hash);
    const next = selectionOf(link);
    if (next) {
      if (!sameSelection(current, next) || currentView !== "sessions") apply(next);
    } else if (current && (!link || (link.kind === "view" && link.view === "sessions"))) {
      apply(null);
    }
  };

  if (hasWindow) {
    const onHashChange = () => open(window.location.hash);
    window.addEventListener("hashchange", onHashChange);
    window.addEventListener("popstate", syncFromLocation);
    onCleanup(() => {
      window.removeEventListener("hashchange", onHashChange);
      window.removeEventListener("popstate", syncFromLocation);
    });
  }
  const unsubscribe = platform.onNavigate?.((url, sessionId) =>
    open(sessionId ? { kind: "session", sessionId } : url),
  );
  if (unsubscribe) onCleanup(unsubscribe);

  return {
    view,
    navigate,
    selection,
    select,
    back,
    open,
    onDeepLink(handler) {
      handlers.add(handler);
      const link = pending;
      if (link) {
        pending = null;
        // Let the registering component finish setting up before it handles the link.
        queueMicrotask(() => open(link));
      }
      return () => handlers.delete(handler);
    },
  };
}

export const NavigationContext = createContext<Navigation>();

export function useNavigation(): Navigation {
  return useContext(NavigationContext);
}
