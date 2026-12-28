import { createSignal, onCleanup, type Accessor } from "solid-js";
import { LOCAL_HOST_ID, isLocalHost, normalizeHostId } from "../daemon/hosts";
import { parseDeepLink, type DeepLink } from "./deep-link";
import { useNavigation } from "./navigation";

export function itemHash(viewId: string, id: string | null, hostId?: string | null): string {
  if (!id) return `#/${viewId}`;
  const prefix = hostId && !isLocalHost(hostId) ? `#/host/${encodeURIComponent(hostId)}` : "#";
  return `${prefix}/${viewId}/${encodeURIComponent(id)}`;
}

export const prHash = (prId: string, hostId?: string | null) => itemHash("prs", prId, hostId);
export const routineHash = (routineId: string, hostId?: string | null) => itemHash("routines", routineId, hostId);
export const projectHash = (projectId: string, hostId?: string | null) => itemHash("projects", projectId, hostId);

/** `#/{viewId}/{id}` → id; ids with unencoded slashes (PR ids, paths) come back joined. */
export function itemIdFromLink(link: DeepLink | null, viewId: string): string | null | undefined {
  if (link?.kind !== "view" || link.view !== viewId) return undefined;
  return link.rest.length > 0 ? link.rest.join("/") : null;
}

export function itemTargetFromLink(
  link: DeepLink | null,
  viewId: string,
): { id: string | null; hostId: string } | undefined {
  const id = itemIdFromLink(link, viewId);
  if (id === undefined) return undefined;
  return { id, hostId: normalizeHostId(link?.kind === "view" ? link.hostId : undefined) };
}

export interface RouteSelection {
  selected: Accessor<string | null>;
  selectedHost: Accessor<string>;
  /**
   * Opens an item (or the list with `null`) and switches to the view. Opening one from the list
   * adds a history entry so the system back gesture closes it; `replace` skips that.
   */
  select(id: string | null, options?: { replace?: boolean; hostId?: string }): void;
  /** Back to the list: pops the history entry `select` added, if it did. */
  back(): void;
  /** Writes the current selection into the URL, e.g. after the view's tab was tapped. */
  syncHash(): void;
}

/**
 * The selected item of a list/detail view, kept in the URL as `#/{viewId}/{id}` (or
 * `#/host/{hostId}/{viewId}/{id}` for remote hosts). It lives in the shell view's factory, so it
 * survives switching tabs and links reach it while the view is closed.
 */
export function createRouteSelection(viewId: string): RouteSelection {
  const nav = useNavigation();
  const hasWindow = typeof window !== "undefined";
  const mark = `leash-${viewId}`;
  const initial = hasWindow ? itemTargetFromLink(parseDeepLink(window.location.hash), viewId) : undefined;
  // Writes commit on the next flush, so reads in the same tick go through these copies.
  let current: string | null = initial?.id ?? null;
  let currentHost: string = initial?.hostId ?? LOCAL_HOST_ID;
  const [selected, setSelected] = createSignal<string | null>(current);
  const [selectedHost, setSelectedHost] = createSignal<string>(currentHost);

  const set = (id: string | null, hostId?: string) => {
    const nextHost = id ? normalizeHostId(hostId) : LOCAL_HOST_ID;
    current = id;
    currentHost = nextHost;
    setSelected(id);
    setSelectedHost(nextHost);
  };

  const write = (id: string | null, hostId: string, push: boolean) => {
    if (!hasWindow) return;
    try {
      const hash = itemHash(viewId, id, hostId);
      if (push) window.history.pushState({ leashNav: mark }, "", hash);
      else window.history.replaceState(window.history.state, "", hash);
    } catch {
      // history can be unavailable in restricted contexts
    }
  };

  onCleanup(
    nav.onDeepLink((link) => {
      const target = itemTargetFromLink(link, viewId);
      if (target === undefined) return false;
      set(target.id, target.hostId);
      // navigate() writes `#/{viewId}`; the item goes back on top.
      nav.navigate(viewId);
      write(target.id, target.hostId, false);
      return true;
    }),
  );

  if (hasWindow) {
    // Going back over an entry `select` pushed: the URL is the source of truth.
    const onPop = () => {
      const target = itemTargetFromLink(parseDeepLink(window.location.hash), viewId);
      if (target !== undefined && (target.id !== current || target.hostId !== currentHost)) {
        set(target.id, target.hostId);
      }
    };
    window.addEventListener("popstate", onPop);
    onCleanup(() => window.removeEventListener("popstate", onPop));
  }

  return {
    selected,
    selectedHost,
    select(id, options = {}) {
      const prev = current;
      const nextHost = id ? normalizeHostId(options.hostId) : LOCAL_HOST_ID;
      set(id, nextHost);
      if (nav.view() !== viewId) nav.navigate(viewId);
      write(id, nextHost, Boolean(id && !prev && !options.replace));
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
      set(null, LOCAL_HOST_ID);
      write(null, LOCAL_HOST_ID, false);
    },
    syncHash: () => write(current, currentHost, false),
  };
}
