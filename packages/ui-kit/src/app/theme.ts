import { createContext, createEffect, createMemo, createSignal, onCleanup, useContext } from "solid-js";
import { APP_ICONS } from "../components/icons";

export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "sable" | "black-and-tan";

export const THEME_STORAGE_KEY = "sentinel_theme";

export const THEME_META_COLORS: Record<ResolvedTheme, string> = {
  sable: "#FBF8F3",
  "black-and-tan": "#111114",
};

export const THEME_LABELS: Record<ResolvedTheme, string> = {
  sable: "Sable",
  "black-and-tan": "Black-and-Tan",
};

export function parseThemePreference(raw: string | null | undefined): ThemePreference {
  if (raw === "light" || raw === "dark" || raw === "system") return raw;
  return "system";
}

export function resolveTheme(preference: ThemePreference, systemDark: boolean): ResolvedTheme {
  if (preference === "light") return "sable";
  if (preference === "dark") return "black-and-tan";
  return systemDark ? "black-and-tan" : "sable";
}

export function readStoredTheme(storage?: Pick<Storage, "getItem"> | null): ThemePreference {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    return parseThemePreference(store?.getItem(THEME_STORAGE_KEY));
  } catch {
    return "system";
  }
}

export function writeStoredTheme(pref: ThemePreference, storage?: Pick<Storage, "setItem"> | null): void {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    store?.setItem(THEME_STORAGE_KEY, pref);
  } catch {
    // storage can be unavailable in restricted contexts
  }
}

export function systemPrefersDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

/**
 * Applies the resolved theme to `<html>`, updates `<meta name="theme-color">`, and updates
 * the dynamic favicon link so the browser tab / PWA chrome matches even when the user
 * overrides the OS color scheme.
 */
export function applyThemeToDocument(resolved: ResolvedTheme, doc?: Document | null): void {
  const d = doc ?? (typeof document !== "undefined" ? document : null);
  if (!d) return;
  const dark = resolved === "black-and-tan";
  const root = d.documentElement;
  root.dataset.theme = resolved;
  root.classList.toggle("dark", dark);
  root.style.colorScheme = dark ? "dark" : "light";

  if (d.head) {
    // Keep a single managed theme-color meta without a `media` attribute so explicit Light/Dark
    // choices override OS media queries in Safari/Chrome/iOS PWA.
    const existingMetas = d.head.querySelectorAll('meta[name="theme-color"]');
    let managed = d.head.querySelector('meta[name="theme-color"][data-theme-managed="true"]') as HTMLMetaElement | null;
    existingMetas.forEach((m) => {
      if (m !== managed) m.remove();
    });
    if (!managed) {
      managed = d.createElement("meta");
      managed.name = "theme-color";
      managed.dataset.themeManaged = "true";
      d.head.appendChild(managed);
    }
    managed.content = THEME_META_COLORS[resolved];

    const existingScheme = d.head.querySelector('meta[name="color-scheme"]') as HTMLMetaElement | null;
    if (existingScheme) existingScheme.content = dark ? "dark" : "light";

    let favicon = d.head.querySelector('link[rel="icon"][data-theme-managed="true"]') as HTMLLinkElement | null;
    if (!favicon) {
      d.head.querySelectorAll('link[rel="icon"], link[rel="shortcut icon"]').forEach((el) => el.remove());
      favicon = d.createElement("link");
      favicon.rel = "icon";
      favicon.type = "image/png";
      favicon.dataset.themeManaged = "true";
      d.head.appendChild(favicon);
    }
    favicon.href = APP_ICONS[resolved].favicon;
  }
}

export interface ThemeController {
  preference: () => ThemePreference;
  resolved: () => ResolvedTheme;
  isDark: () => boolean;
  setPreference: (next: ThemePreference) => void;
}

export interface CreateThemeOptions {
  initial?: ThemePreference;
  onApply?: (resolved: ResolvedTheme, preference: ThemePreference) => void;
}

export function createThemeController(options: CreateThemeOptions = {}): ThemeController {
  const [preference, setPreferenceSignal] = createSignal<ThemePreference>(options.initial ?? readStoredTheme());
  const [sysDark, setSysDark] = createSignal<boolean>(systemPrefersDark());

  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setSysDark(e.matches);
    mq.addEventListener("change", onChange);
    onCleanup(() => mq.removeEventListener("change", onChange));
  }

  const resolved = createMemo<ResolvedTheme>(() => resolveTheme(preference(), sysDark()));
  const isDark = () => resolved() === "black-and-tan";

  const setPreference = (next: ThemePreference) => {
    const normalized = parseThemePreference(next);
    setPreferenceSignal(normalized);
    writeStoredTheme(normalized);
  };

  createEffect(
    () => [resolved(), preference()] as const,
    ([res, pref]) => {
      applyThemeToDocument(res);
      options.onApply?.(res, pref);
    },
  );

  return { preference, resolved, isDark, setPreference };
}

function fallbackThemeController(): ThemeController {
  const isDocDark = () => {
    if (typeof document === "undefined") return true;
    const root = document.documentElement;
    if (root.dataset.theme === "sable") return false;
    if (root.dataset.theme === "black-and-tan") return true;
    return root.classList.contains("dark");
  };
  return {
    preference: () => readStoredTheme(),
    resolved: () => (isDocDark() ? "black-and-tan" : "sable"),
    isDark: isDocDark,
    setPreference: (next) => {
      const pref = parseThemePreference(next);
      writeStoredTheme(pref);
      applyThemeToDocument(resolveTheme(pref, systemPrefersDark()));
    },
  };
}

export const ThemeContext = createContext<ThemeController>(fallbackThemeController());

export function useTheme(): ThemeController {
  return useContext(ThemeContext);
}
