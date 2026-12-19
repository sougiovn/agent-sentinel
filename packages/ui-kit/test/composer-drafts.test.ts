import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  COMPOSER_DRAFTS_STORAGE_KEY,
  clearAllInMemoryDraftAttachments,
  clearComposerDraft,
  composerDraftKey,
  hasDraft,
  onDraftChange,
  readDraftAttachments,
  readDraftText,
  writeDraftAttachments,
  writeDraftText,
} from "../src/lib/composer-drafts";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

const originalStorage = globalThis.localStorage;

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    value: createMemoryStorage(),
    configurable: true,
    writable: true,
  });
  clearAllInMemoryDraftAttachments();
});

afterEach(() => {
  clearAllInMemoryDraftAttachments();
  Object.defineProperty(globalThis, "localStorage", {
    value: originalStorage,
    configurable: true,
    writable: true,
  });
});

describe("composer-drafts", () => {
  test("scopes draft keys by host, kind, and conversation id", () => {
    expect(composerDraftKey("local", "session", "s1")).toBe("local:session:s1");
    expect(composerDraftKey(null, "room", "r1")).toBe("local:room:r1");
    expect(composerDraftKey("remote-1", "session", "s1")).toBe("remote-1:session:s1");
  });

  test("persists non-empty text drafts in localStorage and removes key when empty", () => {
    const k1 = composerDraftKey("local", "session", "s1");
    const k2 = composerDraftKey("local", "room", "r1");

    expect(readDraftText(k1)).toBe("");

    writeDraftText(k1, "Hello world");
    writeDraftText(k2, "@bot please check");
    expect(readDraftText(k1)).toBe("Hello world");
    expect(readDraftText(k2)).toBe("@bot please check");

    writeDraftText(k1, "");
    expect(readDraftText(k1)).toBe("");
    expect(readDraftText(k2)).toBe("@bot please check");

    writeDraftText(k2, "");
    expect(localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)).toBeNull();
  });

  test("tolerates malformed JSON in localStorage", () => {
    localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, "{not-json");
    const k = composerDraftKey("local", "session", "s1");
    expect(readDraftText(k)).toBe("");
    writeDraftText(k, "recovered");
    expect(readDraftText(k)).toBe("recovered");
  });

  test("reports draft presence and notifies subscribers on text and attachment changes", () => {
    const k = composerDraftKey("local", "session", "s1");
    let changes = 0;
    const unsubscribe = onDraftChange(() => changes++);

    expect(hasDraft(k)).toBe(false);
    writeDraftText(k, "   ");
    expect(hasDraft(k)).toBe(false);
    writeDraftText(k, "hello");
    expect(hasDraft(k)).toBe(true);
    const afterText = changes;

    writeDraftAttachments(k, {
      images: [],
      files: [{ id: "f1", name: "notes.txt", mime_type: "text/plain", size: 4, data_b64: "dGVzdA==" }],
    });
    expect(changes).toBeGreaterThan(afterText);
    writeDraftText(k, "");
    expect(hasDraft(k)).toBe(true); // attachment remains

    const beforeClear = changes;
    clearComposerDraft(k);
    expect(hasDraft(k)).toBe(false);
    expect(changes).toBeGreaterThan(beforeClear);

    const beforeUnsubscribe = changes;
    unsubscribe();
    writeDraftText(k, "ignored");
    expect(changes).toBe(beforeUnsubscribe);
    clearComposerDraft(k);
  });

  test("stores attachments in memory and clears both text and attachments together", () => {
    const k = composerDraftKey("local", "session", "s1");
    writeDraftText(k, "with file");
    writeDraftAttachments(k, {
      images: [],
      files: [{ id: "f1", name: "notes.txt", mime_type: "text/plain", size: 4, data_b64: "dGVzdA==" }],
    });

    const loaded = readDraftAttachments(k);
    expect(loaded.files).toHaveLength(1);
    expect(loaded.files[0]!.name).toBe("notes.txt");

    clearComposerDraft(k);
    expect(readDraftText(k)).toBe("");
    expect(readDraftAttachments(k)).toEqual({ images: [], files: [] });
  });
});
