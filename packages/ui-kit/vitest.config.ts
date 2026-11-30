import { defineConfig } from "vitest/config";
import { playwright } from "@vitest/browser-playwright";
import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";

// Component tests run in a real Chromium, not a DOM emulator. Logic-only tests run there too, so
// there is one runner and one environment.
export default defineConfig({
  plugins: [solid(), tailwindcss()],
  // @ui-sdk/solid ships JSX under its "solid" export condition. Vite's dependency pre-bundling
  // (Rolldown + Oxc) compiles that JSX with Oxc's React default ("React is not defined"), so
  // keep it out of pre-bundling and let the Solid plugin compile it.
  // Pre-bundle the terminal packages up front; discovering them mid-run makes Vite reload and the
  // first run after a cache clear fails to import the terminal tests.
  optimizeDeps: { exclude: ["@ui-sdk/solid"], include: ["@wterm/dom", "@wterm/ghostty"] },
  test: {
    include: ["test/**/*.test.{ts,tsx}"],
    browser: {
      enabled: true,
      provider: playwright(),
      headless: true,
      instances: [
        { browser: "chromium", name: "desktop", viewport: { width: 1280, height: 800 } },
        { browser: "chromium", name: "phone", viewport: { width: 390, height: 844 } },
      ],
    },
  },
});
