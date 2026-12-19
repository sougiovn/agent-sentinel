import { createContext, createSignal, onSettled, useContext } from "solid-js";
import type { JSX } from "@solidjs/web";

export const SIDEBAR_STORAGE_KEY = "leash_sidebar_collapsed";
export const LIST_RAIL_STORAGE_KEY = "leash_list_rail_collapsed";
export const LIST_RAIL_WIDTH_STORAGE_KEY = "leash_list_rail_width";
export const LIST_RAIL_MIN_WIDTH = 220;
export const LIST_RAIL_MAX_RATIO = 0.5;

function readCollapsed(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(SIDEBAR_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function writeCollapsed(collapsed: boolean): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? "true" : "false");
    }
  } catch {
    // Storage can be unavailable in restricted contexts.
  }
}

function readListRails(): Record<string, boolean> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(LIST_RAIL_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeListRails(map: Record<string, boolean>): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(LIST_RAIL_STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    // Storage can be unavailable in restricted contexts.
  }
}

function readListRailWidth(): number | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(LIST_RAIL_WIDTH_STORAGE_KEY);
    if (!raw) return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < LIST_RAIL_MIN_WIDTH) return null;
    return Math.round(n);
  } catch {
    return null;
  }
}

function writeListRailWidth(width: number | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (width === null) {
      localStorage.removeItem(LIST_RAIL_WIDTH_STORAGE_KEY);
    } else {
      localStorage.setItem(LIST_RAIL_WIDTH_STORAGE_KEY, String(Math.round(Math.max(LIST_RAIL_MIN_WIDTH, width))));
    }
  } catch {
    // Storage can be unavailable in restricted contexts.
  }
}

export interface HeaderActionsRegistration {
  id: number;
  render: () => JSX.Element;
}

/**
 * Shared shell chrome state:
 * - `immersive` / `hold`: lets a pushed full-screen layer (e.g. a chat on a phone) hide the
 *   shell's header and bottom tabs while it is shown.
 * - `sidebarCollapsed` / `toggleSidebar`: wide-screen primary rail collapse state, persisted in
 *   `localStorage` across restarts.
 * - `listRailCollapsed` / `toggleListRail`: per-view second rail (SplitView list) collapse state,
 *   persisted in `localStorage` across restarts.
 * - `listRailWidth` / `setListRailWidth`: shared pixel width of the second rail across all views,
 *   persisted in `localStorage` (`null` means use the responsive default).
 * - `headerActions` / `setHeaderActions`: contextual right-side topbar actions registered by the
 *   currently open view on wide screens.
 */
export interface ShellChrome {
  immersive: () => boolean;
  /** Returns the release function; the chrome comes back once every holder released it. */
  hold(): () => void;
  sidebarCollapsed: () => boolean;
  setSidebarCollapsed(collapsed: boolean): void;
  toggleSidebar(): void;
  listRailCollapsed(railId: string): boolean;
  setListRailCollapsed(railId: string, collapsed: boolean): void;
  toggleListRail(railId: string): void;
  listRailWidth: () => number | null;
  setListRailWidth(width: number | null): void;
  activeListRail: () => string | null;
  /** Registers the currently mounted collapsible list rail for Command Palette integration. */
  registerListRail(railId: string): () => void;
  /** Contextual right-side topbar actions for the active view. */
  headerActions: () => HeaderActionsRegistration | null;
  /** Registers contextual topbar actions; returns a cleanup that clears only this registration. */
  setHeaderActions(render: (() => JSX.Element) | null): () => void;
}

export function createShellChrome(): ShellChrome {
  const [holders, setHolders] = createSignal(0);
  const [sidebarCollapsed, setCollapsedSignal] = createSignal(readCollapsed());
  const [listRails, setListRails] = createSignal<Record<string, boolean>>(readListRails());
  const [listRailWidth, setListRailWidthSignal] = createSignal<number | null>(readListRailWidth());
  const [activeListRail, setActiveListRail] = createSignal<string | null>(null);
  const [headerActions, setHeaderActionsSignal] = createSignal<HeaderActionsRegistration | null>(null);
  let nextHeaderActionsId = 0;

  const setSidebarCollapsed = (next: boolean) => {
    setCollapsedSignal(next);
    writeCollapsed(next);
  };

  const setListRailCollapsed = (railId: string, next: boolean) => {
    setListRails((prev) => {
      const updated = { ...prev, [railId]: next };
      writeListRails(updated);
      return updated;
    });
  };

  const setListRailWidth = (next: number | null) => {
    const normalized = next === null ? null : Math.round(Math.max(LIST_RAIL_MIN_WIDTH, next));
    setListRailWidthSignal(normalized);
    writeListRailWidth(normalized);
  };

  return {
    immersive: () => holders() > 0,
    hold() {
      setHolders((n) => n + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        setHolders((n) => Math.max(0, n - 1));
      };
    },
    sidebarCollapsed,
    setSidebarCollapsed,
    toggleSidebar() {
      setSidebarCollapsed(!sidebarCollapsed());
    },
    listRailCollapsed(railId: string) {
      return Boolean(listRails()[railId]);
    },
    setListRailCollapsed,
    toggleListRail(railId: string) {
      setListRailCollapsed(railId, !listRails()[railId]);
    },
    listRailWidth,
    setListRailWidth,
    activeListRail,
    registerListRail(railId: string) {
      setActiveListRail(railId);
      return () => {
        if (activeListRail() === railId) setActiveListRail(null);
      };
    },
    headerActions,
    setHeaderActions(render) {
      if (!render) {
        setHeaderActionsSignal(null);
        return () => {};
      }
      const id = ++nextHeaderActionsId;
      setHeaderActionsSignal({ id, render });
      return () => {
        setHeaderActionsSignal((cur) => (cur?.id === id ? null : cur));
      };
    },
  };
}

export const ShellChromeContext = createContext<ShellChrome | null>(null);

export function useShellChrome(): ShellChrome | null {
  return useContext(ShellChromeContext);
}

/** Registers contextual right-side topbar actions for the lifetime of the calling view. */
export function useHeaderActions(render: () => JSX.Element): void {
  const chrome = useShellChrome();
  if (!chrome) return;
  onSettled(() => chrome.setHeaderActions(render));
}
