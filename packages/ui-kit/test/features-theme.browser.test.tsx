import { afterEach, describe, expect, test, vi } from "vitest";
import { THEME_META_COLORS, THEME_STORAGE_KEY } from "../src/app/theme";
import { LeashIcon } from "../src/components/LeashIcon";
import { LEASH_LOADER_URLS, LeashLoader } from "../src/components/LeashLoader";
import { SettingsView } from "../src/features/settings/SettingsView";
import { $, mountAdmin, tap, useAdminTestEnv, waitFor } from "./helpers-admin";

useAdminTestEnv();

afterEach(() => {
  localStorage.removeItem(THEME_STORAGE_KEY);
});

describe("appearance theme switcher", () => {
  test("defaults to system and switches between light (sable), dark (black-and-tan) and system", async () => {
    localStorage.removeItem(THEME_STORAGE_KEY);
    const setTheme = vi.fn();
    mountAdmin(
      () => (
        <div>
          <div data-test-icon="">
            <LeashIcon class="h-6 w-6" />
          </div>
          <div data-test-loader="">
            <LeashLoader class="h-6 w-6" />
          </div>
          <SettingsView />
        </div>
      ),
      {
        platform: { setTheme },
      },
    );

    const systemBtn = await waitFor(() => {
      const el = $('[data-settings-section="appearance"] [data-theme-option="system"]');
      expect(el).not.toBeNull();
      return el!;
    });
    const lightBtn = $('[data-settings-section="appearance"] [data-theme-option="light"]')!;
    const darkBtn = $('[data-settings-section="appearance"] [data-theme-option="dark"]')!;

    expect(systemBtn.getAttribute("aria-checked")).toBe("true");
    expect(lightBtn.getAttribute("aria-checked")).toBe("false");
    expect(darkBtn.getAttribute("aria-checked")).toBe("false");

    // Switch to Light (Sable)
    tap(lightBtn);
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("sable"));
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(lightBtn.getAttribute("aria-checked")).toBe("true");
    expect($('[data-test-icon] [data-leash-icon]')?.getAttribute("data-icon-theme")).toBe("sable");
    const lightLoader = $('[data-test-loader] [data-leash-loader]')!;
    const lightSrc = lightLoader.getAttribute("src");
    expect(lightLoader.getAttribute("data-loader-theme")).toBe("sable");
    expect(lightSrc).toBe(LEASH_LOADER_URLS.sable);
    expect(lightLoader.getAttribute("alt")).toBe("");
    expect(lightLoader.getAttribute("aria-hidden")).toBe("true");
    expect(
      (document.head.querySelector('meta[name="theme-color"]') as HTMLMetaElement | null)?.content,
    ).toBe(THEME_META_COLORS.sable);
    expect(setTheme).toHaveBeenCalledWith("sable", "light");

    // Switch to Dark (Black-and-Tan)
    tap(darkBtn);
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("black-and-tan"));
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(darkBtn.getAttribute("aria-checked")).toBe("true");
    expect($('[data-test-icon] [data-leash-icon]')?.getAttribute("data-icon-theme")).toBe("black-and-tan");
    const darkLoader = $('[data-test-loader] [data-leash-loader]')!;
    expect(darkLoader.getAttribute("data-loader-theme")).toBe("black-and-tan");
    expect(darkLoader.getAttribute("src")).toBe(LEASH_LOADER_URLS["black-and-tan"]);
    expect(darkLoader.getAttribute("src")).not.toBe(lightSrc);
    expect(
      (document.head.querySelector('meta[name="theme-color"]') as HTMLMetaElement | null)?.content,
    ).toBe(THEME_META_COLORS["black-and-tan"]);
    expect(setTheme).toHaveBeenCalledWith("black-and-tan", "dark");

    // Switch back to System
    tap(systemBtn);
    await waitFor(() => expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("system"));
    expect(systemBtn.getAttribute("aria-checked")).toBe("true");
    const lastCall = setTheme.mock.calls.at(-1);
    expect(lastCall?.[1]).toBe("system");
  });
});
