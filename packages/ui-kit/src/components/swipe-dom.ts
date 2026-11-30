/** Swipe gestures stand down while a dialog is open or a `data-swipe-block` element is shown. */
export function hasOpenModalOrBlocker(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector('[role="dialog"], [data-swipe-block="true"]'));
}

export function blurActiveTextInput(): void {
  const el = document.activeElement;
  if (el instanceof HTMLElement && (el.tagName === "TEXTAREA" || el.tagName === "INPUT")) el.blur();
}
