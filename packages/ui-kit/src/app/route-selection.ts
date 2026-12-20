import { createSignal, onCleanup, type Accessor } from "solid-js";
import { parseDeepLink, type DeepLink } from "./deep-link";
import { useNavigation } from "./navigation";

export function itemHash(viewId: string, id: string | null): string {
  return id ? `#/${viewId}/${encodeURIComponent(id)}` : `#/${viewId}`;
}

export const prHash = (prId: string) => itemHash("prs", prId);
export const routineHash = (routineId: string) => itemHash("routines", routineId);
export const projectHash = (projectId: string) => itemHash("projects", projectId);

/** `#/{viewId}/{id}` → id; ids with unencoded slashes (PR ids, paths) come back joined. */
export function itemIdFromLink(link: DeepLink | null, viewId: string): string | null | undefined {
  if (link?.kind !== "view" || link.view !== viewId) return undefined;
  return link.rest.length > 0 ? link.rest.join("/") : null;
}

export interface RouteSelection {
  selected: Accessor<string | null>;
  /**
   * Opens an item (or the list with `null`) and switches to the view. Opening one from the list
   * adds a history entry so the system back gesture closes it; `replace` skips that.
   */
  select(id: string | null, options?: { replace?: boolean }): void;
  /** Back to the list: pops the history entry `select` added, if it did. */
  back(): void;
  /** Writes the current selection into the URL, e.g. after the view's tab was tapped. */
  syncHash(): void;
}

/**
 * The selected item of a list/detail view, kept in the URL as `#/{viewId}/{id}`. It lives in the
 * shell view's factory, so it survives switching tabs and links reach it while the view is closed.
 */
export function createRouteSelection(viewId: string): RouteSelection {
  const nav = useNavigation();
  const hasWindow = typeof window !== "undefined";
  const mark = `leash-${viewId}`;
  // Writes commit on the next flush, so reads in the same tick go through this copy.
  let current = (hasWindow ? itemIdFromLink(parseDeepLink(window.location.hash), viewId) : null) ?? null;
  const [selected, setSelected] = createSignal<string | null>(current);

  const set = (id: string | null) => {
    current = id;
    setSelected(id);
  };

  const write = (id: string | null, push: boolean) => {
    if (!hasWindow) return;
    try {
      const hash = itemHash(viewId, id);
      if (push) window.history.pushState({ leashNav: mark }, "", hash);
      else window.history.replaceState(window.history.state, "", hash);
    } catch {
      // history can be unavailable in restricted contexts
    }
  };

  onCleanup(
    nav.onDeepLink((link) => {
      const id = itemIdFromLink(link, viewId);
      if (id === undefined) return false;
      set(id);
      // navigate() writes `#/{viewId}`; the item goes back on top.
      nav.navigate(viewId);
      write(id, false);
      return true;
    }),
  );

  if (hasWindow) {
    // Going back over an entry `select` pushed: the URL is the source of truth.
    const onPop = () => {
      const id = itemIdFromLink(parseDeepLink(window.location.hash), viewId);
      if (id !== undefined && id !== current) set(id);
    };
    window.addEventListener("popstate", onPop);
    onCleanup(() => window.removeEventListener("popstate", onPop));
  }

  return {
    selected,
    select(id, options = {}) {
      const prev = current;
      set(id);
      if (nav.view() !== viewId) nav.navigate(viewId);
      write(id, Boolean(id && !prev && !options.replace));
    },
    back() {
      let state: { leashNav?: string } | null = null;
      try {
        state = window.history.state as { leashNav?: string } | null;
      } catch {
        // see write()
      }
      if (current && state?.leashNav === mark) {
        window.history.back();
        return;
      }
      set(null);
      write(null, false);
    },
    syncHash: () => write(current, false),
  };
}
