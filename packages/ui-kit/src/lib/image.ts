import type { PromptImage } from "../daemon/generated/protocol";

export interface PreparedPromptImage extends PromptImage {
  id: string;
  previewUrl: string;
}

const MAX_DIMENSION = 1600;
const RAW_PASSTHROUGH_MAX_BYTES = 600 * 1024;
const MAX_GIF_BYTES = 4 * 1024 * 1024;
const SUPPORTED_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Failed to read image data"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read image file"));
    reader.readAsDataURL(blob);
  });
}

function loadImageElement(blob: Blob): Promise<{ img: HTMLImageElement; revoke: () => void }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => resolve({ img, revoke: () => URL.revokeObjectURL(url) });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Unsupported or unreadable image"));
    };
    img.src = url;
  });
}

function splitDataUrl(dataUrl: string): { mimeType: string; base64: string } {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) throw new Error("Invalid image data URL");
  const header = dataUrl.slice(0, comma);
  const base64 = dataUrl.slice(comma + 1);
  const match = /^data:([^;]+);base64$/i.exec(header);
  const mimeType = (match?.[1] ?? "image/jpeg").toLowerCase();
  return { mimeType: mimeType === "image/jpg" ? "image/jpeg" : mimeType, base64 };
}

export function promptImageDataUrl(img: Pick<PromptImage, "mime_type" | "data_b64">): string {
  return `data:${img.mime_type};base64,${img.data_b64}`;
}

export async function prepareImageForPrompt(file: File): Promise<PreparedPromptImage> {
  const rawMime = (file.type || "").toLowerCase();
  const normalizedRawMime = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const name = file.name || null;

  if (normalizedRawMime === "image/gif" && file.size <= MAX_GIF_BYTES) {
    const dataUrl = await readAsDataUrl(file);
    const { mimeType, base64 } = splitDataUrl(dataUrl);
    return {
      id,
      name,
      mime_type: mimeType,
      data_b64: base64,
      previewUrl: dataUrl,
    };
  }

  const { img, revoke } = await loadImageElement(file);
  try {
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) {
      throw new Error("Image has zero dimensions");
    }

    const longest = Math.max(width, height);
    if (
      SUPPORTED_MIMES.has(normalizedRawMime) &&
      longest <= MAX_DIMENSION &&
      file.size <= RAW_PASSTHROUGH_MAX_BYTES
    ) {
      const dataUrl = await readAsDataUrl(file);
      const { mimeType, base64 } = splitDataUrl(dataUrl);
      return {
        id,
        name,
        mime_type: mimeType,
        data_b64: base64,
        previewUrl: dataUrl,
      };
    }

    const scale = longest > MAX_DIMENSION ? MAX_DIMENSION / longest : 1;
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Canvas 2D context unavailable");
    }
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const encodedUrl = canvas.toDataURL("image/jpeg", 0.86);
    const { mimeType, base64 } = splitDataUrl(encodedUrl);
    return {
      id,
      name,
      mime_type: mimeType,
      data_b64: base64,
      previewUrl: encodedUrl,
    };
  } finally {
    revoke();
  }
}
