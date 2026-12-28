import { itemHash } from "../../app/route-selection";
import type { PhosphorIconName } from "../../components/PhosphorIcon";
import type { ArtifactKind, ArtifactSummary } from "../../daemon/generated/protocol";
import type { BadgeVariant } from "../../lib/format";

export const ARTIFACT_KINDS: readonly ArtifactKind[] = ["html", "markdown", "image", "video", "file"];

const ARTIFACT_KIND_VARIANT: Record<ArtifactKind, BadgeVariant> = {
  html: "info",
  markdown: "default",
  image: "success",
  video: "warning",
  file: "secondary",
};

export function artifactKindVariant(kind: ArtifactKind | string): BadgeVariant {
  return ARTIFACT_KIND_VARIANT[kind as ArtifactKind] ?? "secondary";
}

export function artifactKindLabel(kind: ArtifactKind | string): string {
  switch (kind) {
    case "html":
      return "HTML";
    case "markdown":
      return "Markdown";
    case "image":
      return "Image";
    case "video":
      return "Video";
    case "file":
      return "File";
    default:
      return String(kind);
  }
}

export function artifactKindIcon(kind: ArtifactKind | string): PhosphorIconName {
  switch (kind) {
    case "html":
      return "code";
    case "markdown":
      return "file";
    case "image":
      return "image";
    case "video":
      return "play";
    case "file":
      return "file";
    default:
      return "file";
  }
}

export function artifactTitle(artifact: Pick<ArtifactSummary, "title" | "original_filename" | "id">): string {
  return artifact.title || artifact.original_filename || artifact.id;
}

export function formatArtifactSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  const digits = value >= 100 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

export const artifactHash = (id: string, hostId?: string | null) => itemHash("artifacts", id, hostId);

/** Resolves a relative URL against the current page origin when running in a browser. */
function resolvePageUrl(url: string): string {
  if (!url || /^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
  if (typeof window === "undefined" || !window.location?.origin || window.location.origin === "null") return url;
  try {
    return new URL(url, window.location.origin).href;
  } catch {
    return url;
  }
}

/**
 * A shareable/openable artifact link: the daemon's absolute URL when it has one, otherwise the
 * active-connection capability URL resolved to an absolute URL in browsers. Relative
 * `/artifacts/{id}` values from list responses stay relative to the active host/base path, not
 * to an unrelated origin.
 */
export function artifactShareUrl(artifact: Pick<ArtifactSummary, "url">, fallback: string): string {
  const raw = artifact.url?.trim() ?? "";
  if (raw && /^https?:\/\//i.test(raw)) return raw;
  return resolvePageUrl(fallback.trim() || raw);
}
