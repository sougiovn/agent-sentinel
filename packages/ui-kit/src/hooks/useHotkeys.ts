import { onCleanup } from "solid-js";
import { isApplePlatform, isEditableElement } from "../lib/device";
import { matchesHotkey, parseHotkey } from "./hotkey";

export interface HotkeyBinding {
  /** e.g. `mod+k` (Cmd on Apple platforms, Ctrl elsewhere), `escape`, `shift+?`. */
  combo: string;
  handler: (event: KeyboardEvent) => void;
  /** Fire while focus is in an input, textarea or contenteditable. Off by default. */
  allowInEditable?: boolean;
  /** Defaults to true. */
  preventDefault?: boolean;
  /** Only handle (and swallow) the event when this holds, e.g. focus is in one field. */
  when?: (event: KeyboardEvent) => boolean;
}

export function useHotkeys(bindings: HotkeyBinding[], target: Window | HTMLElement = window): void {
  const apple = isApplePlatform();
  const parsed = bindings.map((b) => ({ ...b, hotkey: parseHotkey(b.combo) }));
  const onKeyDown = (event: Event) => {
    const e = event as KeyboardEvent;
    if (e.isComposing) return;
    const editable = isEditableElement(e.target instanceof Element ? e.target : null);
    for (const b of parsed) {
      if (editable && !b.allowInEditable) continue;
      if (!matchesHotkey(e, b.hotkey, apple)) continue;
      if (b.when && !b.when(e)) continue;
      if (b.preventDefault !== false) e.preventDefault();
      b.handler(e);
      return;
    }
  };
  target.addEventListener("keydown", onKeyDown);
  onCleanup(() => target.removeEventListener("keydown", onKeyDown));
}
