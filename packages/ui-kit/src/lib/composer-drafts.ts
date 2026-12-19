import type { PreparedPromptFile } from "./attachments";
import type { PreparedPromptImage } from "./image";

export const COMPOSER_DRAFTS_STORAGE_KEY = "leash_composer_drafts_v1";

export type ComposerDraftKind = "session" | "room";

export interface ComposerDraftAttachments {
  images: PreparedPromptImage[];
  files: PreparedPromptFile[];
}

const attachmentMemory = new Map<string, ComposerDraftAttachments>();
const draftListeners = new Set<() => void>();

function notifyDraftChange(): void {
  for (const listener of [...draftListeners]) listener();
}

/** Subscribes to draft text/attachment writes and clears (used by lists to show draft state). */
export function onDraftChange(listener: () => void): () => void {
  draftListeners.add(listener);
  return () => {
    draftListeners.delete(listener);
  };
}

/** Stable key scoping a composer draft to its daemon host and conversation. */
export function composerDraftKey(
  host: string | { id: string } | null | undefined,
  kind: ComposerDraftKind,
  id: string,
): string {
  const hostId = typeof host === "string" ? host : host?.id;
  return `${hostId || "local"}:${kind}:${id}`;
}

function readAllDrafts(): Record<string, string> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.length > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeAllDrafts(map: Record<string, string>): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (Object.keys(map).length === 0) {
      localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
    } else {
      localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    // Storage can be unavailable or full in restricted contexts.
  }
}

export function readDraftText(key: string): string {
  return readAllDrafts()[key] ?? "";
}

/** Whether a conversation has draft text (non-whitespace) or pending draft attachments. */
export function hasDraft(key: string): boolean {
  if (readDraftText(key).trim().length > 0) return true;
  const attachments = attachmentMemory.get(key);
  return Boolean(attachments && (attachments.images.length > 0 || attachments.files.length > 0));
}

export function writeDraftText(key: string, text: string): void {
  const map = readAllDrafts();
  if (text.length === 0) {
    if (!(key in map)) return;
    delete map[key];
  } else {
    if (map[key] === text) return;
    map[key] = text;
  }
  writeAllDrafts(map);
  notifyDraftChange();
}

export function readDraftAttachments(key: string): ComposerDraftAttachments {
  const entry = attachmentMemory.get(key);
  if (!entry) return { images: [], files: [] };
  return { images: entry.images.slice(), files: entry.files.slice() };
}

export function writeDraftAttachments(key: string, attachments: ComposerDraftAttachments): void {
  if (attachments.images.length === 0 && attachments.files.length === 0) {
    if (!attachmentMemory.delete(key)) return;
  } else {
    attachmentMemory.set(key, {
      images: attachments.images.slice(),
      files: attachments.files.slice(),
    });
  }
  notifyDraftChange();
}

export function clearComposerDraft(key: string): void {
  const hadAttachments = attachmentMemory.delete(key);
  const map = readAllDrafts();
  const hadText = key in map;
  if (hadText) {
    delete map[key];
    writeAllDrafts(map);
  }
  if (hadAttachments || hadText) notifyDraftChange();
}

export function clearAllInMemoryDraftAttachments(): void {
  attachmentMemory.clear();
}
