export function isIosDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  // iPadOS reports itself as a Mac; touch points give it away.
  return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

export function isStandalonePwa(): boolean {
  if (typeof window === "undefined") return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return nav.standalone === true || window.matchMedia?.("(display-mode: standalone)").matches === true;
}

/** Apple keyboards use Cmd where others use Ctrl. */
export function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || "");
}

export function isEditableElement(el: Element | null): boolean {
  if (!el || typeof (el as HTMLElement).tagName !== "string") return false;
  const html = el as HTMLElement;
  const tag = html.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || html.isContentEditable === true;
}
