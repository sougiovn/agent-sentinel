import { createEffect, createSignal, untrack, type Accessor } from "solid-js";
import { useToasts } from "../app/toasts";
import type { PromptFile } from "../daemon/generated/protocol";
import {
  MAX_PENDING_FILES,
  MAX_PENDING_IMAGES,
  MAX_TOTAL_FILE_BYTES,
  fileSizeLabel,
  looksLikeImage,
  preparePromptFile,
  type PreparedPromptFile,
} from "../lib/attachments";
import { readDraftAttachments, writeDraftAttachments } from "../lib/composer-drafts";
import { prepareImageForPrompt, type PreparedPromptImage } from "../lib/image";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The attachment state shared by the session and room composers. */
export function useComposerAttachments(draftKey?: Accessor<string>) {
  const toasts = useToasts();
  const initial = draftKey ? untrack(() => readDraftAttachments(draftKey())) : { images: [], files: [] };
  const [images, setImagesSignal] = createSignal<PreparedPromptImage[]>(initial.images);
  const [files, setFilesSignal] = createSignal<PreparedPromptFile[]>(initial.files);
  const [attaching, setAttaching] = createSignal(false);

  const persist = (nextImages: PreparedPromptImage[], nextFiles: PreparedPromptFile[]) => {
    if (!draftKey) return;
    writeDraftAttachments(untrack(draftKey), { images: nextImages, files: nextFiles });
  };

  if (draftKey) {
    let hydratedKey = untrack(draftKey);
    createEffect(draftKey, (key) => {
      if (key === hydratedKey) return;
      hydratedKey = key;
      const saved = readDraftAttachments(key);
      setImagesSignal(saved.images);
      setFilesSignal(saved.files);
    });
  }

  const setImages = (
    next: PreparedPromptImage[] | ((prev: PreparedPromptImage[]) => PreparedPromptImage[]),
  ) => {
    const resolved = typeof next === "function" ? next(untrack(images)) : next;
    setImagesSignal(resolved);
    persist(resolved, untrack(files));
  };

  const setFiles = (
    next: PreparedPromptFile[] | ((prev: PreparedPromptFile[]) => PreparedPromptFile[]),
  ) => {
    const resolved = typeof next === "function" ? next(untrack(files)) : next;
    setFilesSignal(resolved);
    persist(untrack(images), resolved);
  };

  async function addImageFiles(selected: File[]) {
    if (selected.length === 0) return;
    const available = MAX_PENDING_IMAGES - images().length;
    if (available <= 0) {
      toasts.error(`Maximum ${MAX_PENDING_IMAGES} images per message.`);
      return;
    }
    if (selected.length > available) {
      toasts.error(`Maximum ${MAX_PENDING_IMAGES} images per message.`);
    }
    const prepared: PreparedPromptImage[] = [];
    for (const file of selected.slice(0, available)) {
      try {
        prepared.push(await prepareImageForPrompt(file));
      } catch (err) {
        toasts.error(err instanceof Error ? err.message : "Failed to attach image");
      }
    }
    if (prepared.length > 0) setImages((prev) => [...prev, ...prepared]);
  }

  async function addTextFiles(selected: File[]) {
    if (selected.length === 0) return;
    const available = MAX_PENDING_FILES - files().length;
    if (available <= 0) {
      toasts.error(`Maximum ${MAX_PENDING_FILES} files per message.`);
      return;
    }
    if (selected.length > available) {
      toasts.error(`Maximum ${MAX_PENDING_FILES} files per message.`);
    }
    let total = files().reduce((sum, file) => sum + file.size, 0);
    const prepared: PreparedPromptFile[] = [];
    for (const file of selected.slice(0, available)) {
      try {
        const next = await preparePromptFile(file);
        if (total + next.size > MAX_TOTAL_FILE_BYTES) {
          toasts.error(`Attached files exceed the ${fileSizeLabel(MAX_TOTAL_FILE_BYTES)} total limit.`);
          continue;
        }
        total += next.size;
        prepared.push(next);
      } catch (err) {
        toasts.error(message(err));
      }
    }
    if (prepared.length > 0) setFiles((prev) => [...prev, ...prepared]);
  }

  async function add(selected: File[]) {
    if (selected.length === 0 || attaching()) return;
    setAttaching(true);
    try {
      await addImageFiles(selected.filter(looksLikeImage));
      await addTextFiles(selected.filter((file) => !looksLikeImage(file)));
    } finally {
      setAttaching(false);
    }
  }

  function removeImage(id: string) {
    setImages((prev) => prev.filter((img) => img.id !== id));
  }

  function removeFile(file: PromptFile) {
    setFiles((prev) => prev.filter((item) => item !== file));
  }

  function clear() {
    setImagesSignal([]);
    setFilesSignal([]);
    persist([], []);
  }

  return {
    images,
    files,
    attaching,
    add,
    removeImage,
    removeFile,
    clear,
    setImages,
    setFiles,
  };
}
