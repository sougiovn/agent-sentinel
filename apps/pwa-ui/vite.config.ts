import { defineConfig, type Plugin } from "vite";
import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { MANIFEST_FILES, buildManifestJson, type ManifestTheme } from "./src/lib/manifest.ts";

function normalizeBasePath(raw?: string): string {
  const trimmed = (raw ?? "/").trim();
  if (!trimmed || trimmed === "/") return "/";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.endsWith("/") ? withLeading : `${withLeading}/`;
}

const basePath = normalizeBasePath(process.env.VITE_BASE_PATH);
const daemonTarget = process.env.LEASH_DAEMON_URL ?? "http://127.0.0.1:47821";
const manifestThemes = Object.keys(MANIFEST_FILES) as ManifestTheme[];

function pwaManifestPlugin(base: string): Plugin {
  return {
    name: "leash-pwa-manifest",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const reqPath = (req.url ?? "").split("?")[0];
        for (const theme of manifestThemes) {
          const file = MANIFEST_FILES[theme];
          if (reqPath === `${base}${file}` || reqPath === `/${file}`) {
            res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
            res.end(buildManifestJson(base, theme));
            return;
          }
        }
        next();
      });
    },
    generateBundle() {
      for (const theme of manifestThemes) {
        this.emitFile({
          type: "asset",
          fileName: MANIFEST_FILES[theme],
          source: buildManifestJson(base, theme),
        });
      }
    },
  };
}

const apiProxyKey = `${basePath}api`;
const wsProxyKey = `${basePath}ws`;

export default defineConfig({
  base: basePath,
  plugins: [solid(), tailwindcss(), pwaManifestPlugin(basePath)],
  server: {
    host: "127.0.0.1",
    port: 5174,
    proxy: {
      [apiProxyKey]: {
        target: daemonTarget,
        changeOrigin: true,
        rewrite:
          basePath === "/"
            ? undefined
            : (path) => path.replace(new RegExp(`^${basePath.replace(/\/$/, "")}`), ""),
      },
      [wsProxyKey]: {
        target: daemonTarget.replace(/^http/, "ws"),
        ws: true,
        changeOrigin: true,
        rewrite:
          basePath === "/"
            ? undefined
            : (path) => path.replace(new RegExp(`^${basePath.replace(/\/$/, "")}`), ""),
      },
    },
  },
  build: {
    target: "esnext",
  },
});
