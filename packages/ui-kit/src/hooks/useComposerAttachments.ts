import { createSignal } from "solid-js";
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
import { prepareImageForPrompt, type PreparedPromptImage } from "../lib/image";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The attachment state shared by the session and room composers. */
export function useComposerAttachments() {
  const toasts = useToasts();
  const [images, setImages] = createSignal<PreparedPromptImage[]>([]);
  const [files, setFiles] = createSignal<PreparedPromptFile[]>([]);
  const [attaching, setAttaching] = createSignal(false);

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
    setImages([]);
    setFiles([]);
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
