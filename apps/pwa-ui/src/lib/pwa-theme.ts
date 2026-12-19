import type { ResolvedTheme } from "@leash/ui-kit/app";
import { MANIFEST_FILES } from "./manifest";

// Keep these in sync with apps/pwa-ui/public/sw.js.
export const PWA_THEME_DB_NAME = "leash-pwa";
export const PWA_THEME_STORE_NAME = "theme";
export const PWA_THEME_RECORD_KEY = "resolved";

export function manifestHrefForTheme(base: string, resolved: ResolvedTheme): string {
  return `${base}${MANIFEST_FILES[resolved]}`;
}

export function appleTouchIconHref(base: string, resolved: ResolvedTheme, iconName: string): string {
  return `${base}icons/${resolved}/${iconName}`;
}

export interface ApplyPwaThemeAssetsOptions {
  doc?: Document | null;
  base?: string;
}

/** Swaps the manifest link and apple-touch icons to the chosen theme's files. */
export function applyPwaThemeAssets(resolved: ResolvedTheme, options: ApplyPwaThemeAssetsOptions = {}): void {
  const doc = options.doc ?? (typeof document !== "undefined" ? document : null);
  if (!doc) return;
  const manifest = doc.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  const base = options.base ?? manifest?.dataset.themeBase ?? "/";
  if (manifest) manifest.href = manifestHrefForTheme(base, resolved);
  doc.querySelectorAll<HTMLLinkElement>('link[rel="apple-touch-icon"][data-theme-icon]').forEach((link) => {
    const iconName = link.dataset.themeIcon;
    if (iconName) link.href = appleTouchIconHref(base, resolved, iconName);
  });
}

/** Stores the resolved theme in IndexedDB so the service worker can match notification icons. */
export function persistThemeForServiceWorker(resolved: ResolvedTheme): Promise<void> {
  if (typeof indexedDB === "undefined") return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (db?: IDBDatabase) => {
      try {
        db?.close();
      } catch {
        // closing a connection can fail if it was already closed
      }
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      const open = indexedDB.open(PWA_THEME_DB_NAME, 1);
      open.onupgradeneeded = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains(PWA_THEME_STORE_NAME)) db.createObjectStore(PWA_THEME_STORE_NAME);
      };
      open.onerror = () => finish();
      open.onblocked = () => finish();
      open.onsuccess = () => {
        const db = open.result;
        try {
          const tx = db.transaction(PWA_THEME_STORE_NAME, "readwrite");
          tx.objectStore(PWA_THEME_STORE_NAME).put(resolved, PWA_THEME_RECORD_KEY);
          tx.oncomplete = () => finish(db);
          tx.onerror = () => finish(db);
          tx.onabort = () => finish(db);
        } catch {
          finish(db);
        }
      };
    } catch {
      finish();
    }
  });
}
