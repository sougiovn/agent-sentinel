import { describe, expect, test } from "vitest";
import {
  MAX_FILE_BYTES,
  fileSizeLabel,
  isTextFile,
  preparePromptFile,
} from "../src/lib/attachments";

describe("text attachments", () => {
  test("recognizes source and text files by MIME or extension", () => {
    expect(isTextFile(new File(["x"], "notes.txt"))).toBe(true);
    expect(isTextFile(new File(["x"], "src/main.rs"))).toBe(true);
    expect(isTextFile(new File(["x"], "data.json", { type: "application/json" }))).toBe(true);
    expect(isTextFile(new File(["x"], ".gitignore"))).toBe(true);
    expect(isTextFile(new File(["x"], "Dockerfile"))).toBe(true);
    expect(isTextFile(new File(["x"], "photo.png", { type: "image/png" }))).toBe(false);
    expect(isTextFile(new File(["x"], "report.pdf", { type: "application/pdf" }))).toBe(false);
  });

  test("prepares UTF-8 contents as base64", async () => {
    const file = await preparePromptFile(new File(["hello from a file"], "notes.txt", { type: "text/plain" }));
    expect(file.name).toBe("notes.txt");
    expect(file.mime_type).toBe("text/plain");
    expect(file.size).toBe(17);
    expect(atob(file.data_b64)).toBe("hello from a file");
  });

  test("rejects binary files even when their name looks like text", async () => {
    await expect(
      preparePromptFile(new File([new Uint8Array([0xff, 0xfe, 0x00])], "bad.txt", { type: "text/plain" })),
    ).rejects.toThrow("not valid UTF-8");
  });

  test("rejects files over the size limit", async () => {
    const big = new File([new Uint8Array(MAX_FILE_BYTES + 1)], "big.log", { type: "text/plain" });
    await expect(preparePromptFile(big)).rejects.toThrow("larger than");
  });

  test("formats file sizes", () => {
    expect(fileSizeLabel(17)).toBe("17 B");
    expect(fileSizeLabel(2048)).toBe("2.0 KB");
    expect(fileSizeLabel(2 * 1024 * 1024)).toBe("2.0 MB");
  });
});
