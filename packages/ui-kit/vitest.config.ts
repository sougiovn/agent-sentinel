import { defineConfig } from "vitest/config";
import { playwright } from "@vitest/browser-playwright";
import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";

// Component tests run in a real Chromium, not a DOM emulator. Logic-only tests run there too, so
// there is one runner and one environment.
export default defineConfig({
  plugins: [solid(), tailwindcss()],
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
