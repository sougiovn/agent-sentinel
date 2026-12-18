import { describe, expect, test } from "vitest";
import {
  THEME_META_COLORS,
  THEME_STORAGE_KEY,
  parseThemePreference,
  readStoredTheme,
  resolveTheme,
  writeStoredTheme,
} from "../src/app/theme";
import { APP_ICONS, appIconUrl } from "../src/components/icons";

describe("theme helpers", () => {
  test("parses valid theme preferences and defaults to system", () => {
    expect(parseThemePreference(null)).toBe("system");
    expect(parseThemePreference(undefined)).toBe("system");
    expect(parseThemePreference("")).toBe("system");
    expect(parseThemePreference("sepia")).toBe("system");
    expect(parseThemePreference("system")).toBe("system");
    expect(parseThemePreference("light")).toBe("light");
    expect(parseThemePreference("dark")).toBe("dark");
  });

  test("resolves sable for light and black-and-tan for dark", () => {
    expect(resolveTheme("light", true)).toBe("sable");
    expect(resolveTheme("light", false)).toBe("sable");
    expect(resolveTheme("dark", true)).toBe("black-and-tan");
    expect(resolveTheme("dark", false)).toBe("black-and-tan");
    expect(resolveTheme("system", false)).toBe("sable");
    expect(resolveTheme("system", true)).toBe("black-and-tan");
  });

  test("reads and writes preference using storage", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
    };
    expect(readStoredTheme(storage)).toBe("system");
    writeStoredTheme("light", storage);
    expect(map.get(THEME_STORAGE_KEY)).toBe("light");
    expect(readStoredTheme(storage)).toBe("light");
    writeStoredTheme("dark", storage);
    expect(readStoredTheme(storage)).toBe("dark");
  });

  test("exposes bundled sable and black-and-tan app icons and meta colors", () => {
    for (const theme of ["sable", "black-and-tan"] as const) {
      expect(THEME_META_COLORS[theme]).toMatch(/^#[0-9A-Fa-f]{6}$/);
      for (const size of [24, 32, 48, 64, 128] as const) {
        expect(appIconUrl(theme, size)).toBe(APP_ICONS[theme][size]);
        expect(typeof APP_ICONS[theme][size]).toBe("string");
        expect(APP_ICONS[theme][size].length).toBeGreaterThan(0);
      }
      expect(APP_ICONS[theme].favicon.length).toBeGreaterThan(0);
    }
    expect(APP_ICONS.sable[64]).not.toBe(APP_ICONS["black-and-tan"][64]);
  });
});
