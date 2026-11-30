import { createContext, createSignal, onCleanup, useContext, type Accessor } from "solid-js";
import type { Platform } from "../platform";
import { parseDeepLink, viewHash, type DeepLink } from "./deep-link";

/** Returns true when it handled the link; otherwise the next handler (and then the shell) gets it. */
export type DeepLinkHandler = (link: DeepLink) => boolean;

export interface Navigation {
  /** The requested view id; the shell falls back to its first view when no view has this id. */
  view: Accessor<string | null>;
  navigate(viewId: string): void;
  /** Routes a link to the registered handlers, then to the view it names. */
  open(link: DeepLink | string | null): void;
  /**
   * Registers a handler for session/room/view links. A link the page was opened with (push
   * notification, reload) is replayed to the first handler that registers.
   */
  onDeepLink(handler: DeepLinkHandler): () => void;
}

/** The view a link lands on when no handler takes it. */
function fallbackView(link: DeepLink): string | null {
  switch (link.kind) {
    case "view":
      return link.view;
    case "session":
      return "sessions";
    case "room":
      return "sessions";
    case "external":
      return null;
  }
}

function writeHash(viewId: string): void {
  try {
    // replaceState keeps history.state, which the PWA uses for its back stack.
    window.history.replaceState(window.history.state, "", viewHash(viewId));
  } catch {
    // history can be unavailable in restricted contexts
  }
}

export function createNavigation(platform: Pick<Platform, "onNavigate">): Navigation {
  const initial = typeof window === "undefined" ? null : parseDeepLink(window.location.hash);
  const [view, setView] = createSignal<string | null>(initial ? fallbackView(initial) : null);
  const handlers = new Set<DeepLinkHandler>();
  let pending: DeepLink | null = initial && initial.kind !== "view" ? initial : null;

  const navigate = (viewId: string) => {
    setView(viewId);
    if (typeof window !== "undefined") writeHash(viewId);
  };

  const open = (input: DeepLink | string | null) => {
    const link = typeof input === "string" ? parseDeepLink(input) : input;
    if (!link) return;
    for (const handler of handlers) if (handler(link)) return;
    const target = fallbackView(link);
    if (target) navigate(target);
  };

  if (typeof window !== "undefined") {
    const onHashChange = () => open(window.location.hash);
    window.addEventListener("hashchange", onHashChange);
    onCleanup(() => window.removeEventListener("hashchange", onHashChange));
  }
  const unsubscribe = platform.onNavigate?.((url, sessionId) =>
    open(sessionId ? { kind: "session", sessionId } : url),
  );
  if (unsubscribe) onCleanup(unsubscribe);

  return {
    view,
    navigate,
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
