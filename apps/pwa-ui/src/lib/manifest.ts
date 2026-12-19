export type ManifestTheme = "sable" | "black-and-tan";

/** Built manifest files, one per resolved theme. */
export const MANIFEST_FILES: Record<ManifestTheme, string> = {
  sable: "manifest.webmanifest",
  "black-and-tan": "manifest-black-and-tan.webmanifest",
};

// Matches THEME_META_COLORS in packages/ui-kit/src/app/theme.ts.
const MANIFEST_COLORS: Record<ManifestTheme, string> = {
  sable: "#FBF8F3",
  "black-and-tan": "#111114",
};

export function buildManifest(base: string, theme: ManifestTheme) {
  return {
    id: base,
    name: "Leash",
    short_name: "Leash",
    description: "Mobile-first control plane for coding agents, approvals, diffs, and terminals.",
    start_url: base,
    scope: base,
    display: "standalone",
    orientation: "any",
    background_color: MANIFEST_COLORS[theme],
    theme_color: MANIFEST_COLORS[theme],
    icons: [
      {
        src: `${base}icons/${theme}/icon-192x192.png`,
        sizes: "192x192",
        type: "image/png",
        purpose: "any maskable",
      },
      {
        src: `${base}icons/${theme}/icon-512x512.png`,
        sizes: "512x512",
        type: "image/png",
        purpose: "any maskable",
      },
    ],
  };
}

export function buildManifestJson(base: string, theme: ManifestTheme): string {
  return JSON.stringify(buildManifest(base, theme), null, 2);
}
