import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MANIFEST_FILES, buildManifest } from "../src/lib/manifest";
import {
  appleTouchIconHref,
  applyPwaThemeAssets,
  manifestHrefForTheme,
  persistThemeForServiceWorker,
} from "../src/lib/pwa-theme";

const themes = ["sable", "black-and-tan"] as const;

function publicFile(relativePath: string): string {
  return fileURLToPath(new URL(`../public/${relativePath}`, import.meta.url));
}

describe("PWA theme manifests", () => {
  test("emits one manifest per theme with matching icons and colors", () => {
    for (const theme of themes) {
      const manifest = buildManifest("/apps/leash/", theme);
      expect(manifest.id).toBe("/apps/leash/");
      expect(manifest.start_url).toBe("/apps/leash/");
      expect(manifest.scope).toBe("/apps/leash/");
      expect(manifest.theme_color).toBe(theme === "sable" ? "#FBF8F3" : "#111114");
      expect(manifest.background_color).toBe(manifest.theme_color);
      expect(manifest.icons.map((icon) => icon.src)).toEqual([
        `/apps/leash/icons/${theme}/icon-192x192.png`,
        `/apps/leash/icons/${theme}/icon-512x512.png`,
      ]);
      for (const icon of manifest.icons) {
        expect(existsSync(publicFile(icon.src.replace("/apps/leash/", "")))).toBe(true);
      }
    }
    expect(MANIFEST_FILES.sable).not.toBe(MANIFEST_FILES["black-and-tan"]);
  });

  test("index.html points every apple-touch icon at themed assets", () => {
    const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
    expect(html).toContain('data-theme-base="%BASE_URL%"');
    const names = [...html.matchAll(/data-theme-icon="([^"]+)"/g)].map((match) => match[1]!);
    expect(names.length).toBeGreaterThan(0);
    for (const theme of themes) {
      for (const name of names) {
        expect(existsSync(publicFile(`icons/${theme}/${name}`))).toBe(true);
      }
    }
  });
});

describe("PWA theme asset switching", () => {
  test("builds manifest and apple-touch icon URLs with the base path", () => {
    expect(manifestHrefForTheme("/apps/leash/", "sable")).toBe("/apps/leash/manifest.webmanifest");
    expect(manifestHrefForTheme("/apps/leash/", "black-and-tan")).toBe("/apps/leash/manifest-black-and-tan.webmanifest");
    expect(appleTouchIconHref("/apps/leash/", "black-and-tan", "apple-touch-icon-180x180.png")).toBe(
      "/apps/leash/icons/black-and-tan/apple-touch-icon-180x180.png",
    );
  });

  test("updates the manifest link and apple-touch icons", () => {
    const manifest = { dataset: { themeBase: "/apps/leash/" }, href: "/apps/leash/manifest.webmanifest" };
    const icon180 = { dataset: { themeIcon: "apple-touch-icon-180x180.png" }, href: "" };
    const iconDefault = { dataset: { themeIcon: "apple-touch-icon.png" }, href: "" };
    const doc = {
      querySelector: (selector: string) => (selector.includes('rel="manifest"') ? manifest : null),
      querySelectorAll: (selector: string) => (selector.includes("apple-touch-icon") ? [icon180, iconDefault] : []),
    } as unknown as Document;

    applyPwaThemeAssets("black-and-tan", { doc, base: "/apps/leash/" });
    expect(manifest.href).toBe("/apps/leash/manifest-black-and-tan.webmanifest");
    expect(icon180.href).toBe("/apps/leash/icons/black-and-tan/apple-touch-icon-180x180.png");
    expect(iconDefault.href).toBe("/apps/leash/icons/black-and-tan/apple-touch-icon.png");

    applyPwaThemeAssets("sable", { doc });
    expect(manifest.href).toBe("/apps/leash/manifest.webmanifest");
    expect(icon180.href).toBe("/apps/leash/icons/sable/apple-touch-icon-180x180.png");
  });

  test("persists the theme without IndexedDB available", async () => {
    await expect(persistThemeForServiceWorker("sable")).resolves.toBeUndefined();
  });
});
