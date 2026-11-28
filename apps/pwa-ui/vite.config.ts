import { defineConfig, type Plugin } from "vite";
import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";

function normalizeBasePath(raw?: string): string {
  const trimmed = (raw ?? "/").trim();
  if (!trimmed || trimmed === "/") return "/";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.endsWith("/") ? withLeading : `${withLeading}/`;
}

const basePath = normalizeBasePath(process.env.VITE_BASE_PATH);
const daemonTarget = process.env.SENTINEL_DAEMON_URL ?? "http://127.0.0.1:47821";

function buildManifestJson(base: string): string {
  const manifest = {
    id: base,
    name: "Agent Sentinel",
    short_name: "Sentinel",
    description: "Mobile-first control plane for coding agents, approvals, diffs, and terminals.",
    start_url: base,
    scope: base,
    display: "standalone",
    orientation: "portrait-primary",
    background_color: "#09090b",
    theme_color: "#09090b",
    icons: [
      {
        src: `${base}icons/icon-192.png`,
        sizes: "192x192",
        type: "image/png",
        purpose: "any maskable",
      },
      {
        src: `${base}icons/icon-512.png`,
        sizes: "512x512",
        type: "image/png",
        purpose: "any maskable",
      },
      {
        src: `${base}icons/icon.svg`,
        sizes: "any",
        type: "image/svg+xml",
        purpose: "any",
      },
    ],
  };
  return JSON.stringify(manifest, null, 2);
}

function pwaManifestPlugin(base: string): Plugin {
  const manifestPath = `${base}manifest.webmanifest`;
  return {
    name: "sentinel-pwa-manifest",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const reqPath = (req.url ?? "").split("?")[0];
        if (reqPath === manifestPath || reqPath === "/manifest.webmanifest") {
          res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
          res.end(buildManifestJson(base));
          return;
        }
        next();
      });
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "manifest.webmanifest",
        source: buildManifestJson(base),
      });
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
