export interface ParsedHotkey {
  key: string;
  /** Cmd on Apple platforms, Ctrl elsewhere. */
  mod: boolean;
  ctrl: boolean;
  meta: boolean;
  alt: boolean;
  shift: boolean;
}

const KEY_ALIASES: Record<string, string> = {
  esc: "escape",
  space: " ",
  return: "enter",
  up: "arrowup",
  down: "arrowdown",
  left: "arrowleft",
  right: "arrowright",
};

/** Parses combos like `mod+k`, `mod+shift+p`, `escape`. */
export function parseHotkey(combo: string): ParsedHotkey {
  const parts = combo
    .toLowerCase()
    .split("+")
    .map((p) => p.trim());
  // "mod++" binds the plus key itself.
  const last = combo.endsWith("++") ? "+" : (parts.pop() ?? "");
  const mods = new Set(parts.filter(Boolean));
  return {
    key: KEY_ALIASES[last] ?? last,
    mod: mods.has("mod"),
    ctrl: mods.has("ctrl"),
    meta: mods.has("meta") || mods.has("cmd"),
    alt: mods.has("alt") || mods.has("option"),
    shift: mods.has("shift"),
  };
}

export type HotkeyEvent = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> & {
  code?: string;
};

export function matchesHotkey(event: HotkeyEvent, combo: string | ParsedHotkey, apple: boolean): boolean {
  const hk = typeof combo === "string" ? parseHotkey(combo) : combo;
  const wantMeta = hk.meta || (hk.mod && apple);
  const wantCtrl = hk.ctrl || (hk.mod && !apple);
  if (event.metaKey !== wantMeta || event.ctrlKey !== wantCtrl || event.altKey !== hk.alt) return false;
  // Slash + Shift produces "?" on US layouts while keeping code === "Slash", so handle "/"
  // explicitly to keep `mod+/` and `mod+shift+/` distinct across keyboard layouts.
  if (hk.key === "/") {
    if (hk.shift) {
      return event.shiftKey && (event.key === "/" || event.key === "?" || event.code === "Slash");
    }
    return !event.shiftKey && (event.key === "/" || event.code === "Slash");
  }
  if (event.key.toLowerCase() !== hk.key) return false;
  // Symbols like "?" need Shift on most layouts, so Shift only counts for letters, named keys,
  // or when the combo asks for it.
  const symbol = hk.key.length === 1 && !/[a-z0-9]/.test(hk.key);
  return hk.shift ? event.shiftKey : symbol || !event.shiftKey;
}
