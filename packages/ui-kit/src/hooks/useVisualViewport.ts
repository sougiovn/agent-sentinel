import { onSettled } from "solid-js";
import { isEditableElement, isIosDevice, isStandalonePwa } from "../lib/device";

/**
 * Keeps the layout sized to the visual viewport so the iOS keyboard can't scroll the page.
 * Writes on `<html>`:
 * - `--app-height`: the visible height (`#root` and sheets size themselves with it)
 * - `--app-offset-top` / `--app-offset-bottom`: where the visible area sits in the layout viewport
 * - `data-keyboard-open`: set while the on-screen keyboard takes space (drops safe-bottom padding)
 * - `data-ios-translucent-status`: an iOS standalone app whose content runs under the status bar
 */
export function useVisualViewport(): void {
  onSettled(() => {
    let rafId: number | null = null;
    let rafUntil = 0;
    let maxViewportHeight = Math.max(
      window.innerHeight,
      window.visualViewport ? Math.round(window.visualViewport.height) : 0,
    );
    let lastViewportWidth = window.visualViewport ? Math.round(window.visualViewport.width) : window.innerWidth;
    let attemptedScrollReset = false;

    const stopViewportLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const update = () => {
      const vv = window.visualViewport;
      // Pinch zoom changes the visual viewport without the keyboard; leave the layout alone.
      if (vv && Math.abs(vv.scale - 1) > 0.01) return;

      const rootEl = document.documentElement;
      const curWidth = vv ? Math.round(vv.width) : window.innerWidth;
      const layoutHeight = window.innerHeight;
      const height = vv ? Math.round(vv.height) : layoutHeight;

      // A width change is a rotation: the tallest height seen so far no longer applies.
      if (Math.abs(curWidth - lastViewportWidth) > 20) {
        lastViewportWidth = curWidth;
        maxViewportHeight = Math.max(layoutHeight, height);
      } else if (layoutHeight > maxViewportHeight) {
        maxViewportHeight = layoutHeight;
      } else if (height > maxViewportHeight) {
        maxViewportHeight = height;
      }

      // An iOS standalone web clip whose viewport sits behind the status bar needs a little top
      // clearance so headers stay below iOS 26+'s status-bar blur.
      const sat = parseFloat(window.getComputedStyle(rootEl).getPropertyValue("--sat")) || 0;
      if (isIosDevice() && isStandalonePwa() && sat > 0) {
        rootEl.dataset.iosTranslucentStatus = "true";
      } else {
        delete rootEl.dataset.iosTranslucentStatus;
      }

      const fullHeight = Math.max(layoutHeight, maxViewportHeight);
      const heightDiff = Math.max(layoutHeight - height, fullHeight - height);
      const keyboardOpen = heightDiff > 100;

      rootEl.style.setProperty("--app-height", `${height}px`);
      if (keyboardOpen) rootEl.dataset.keyboardOpen = "true";
      else delete rootEl.dataset.keyboardOpen;

      // Focusing a bottom textarea makes WebKit scroll it into view using the pre-keyboard
      // position, shifting the page up while #root shrinks to the visual viewport. First clear
      // any document scroll and try one scrollTo(0, 0) with #root at top: 0 (the focused input
      // is then inside [0, height]). If WebKit still holds visualViewport.offsetTop > 0 on the
      // next frame, pin #root to offsetTop so the composer never floats above an empty gap.
      const hasDocScroll =
        window.scrollY !== 0 || window.scrollX !== 0 || rootEl.scrollTop !== 0 || document.body.scrollTop !== 0;
      if (hasDocScroll) {
        rootEl.scrollTop = 0;
        document.body.scrollTop = 0;
        window.scrollTo(0, 0);
      }

      const offsetTop = vv ? Math.max(0, Math.round(vv.offsetTop)) : 0;
      if (offsetTop === 0) {
        attemptedScrollReset = false;
        rootEl.style.setProperty("--app-offset-top", "0px");
        rootEl.style.setProperty("--app-offset-bottom", `${Math.max(0, fullHeight - height)}px`);
        return;
      }

      if (!attemptedScrollReset) {
        attemptedScrollReset = true;
        rootEl.style.setProperty("--app-offset-top", "0px");
        rootEl.style.setProperty("--app-offset-bottom", `${Math.max(0, fullHeight - height)}px`);
        window.scrollTo(0, 0);
        const settledOffset = vv ? Math.max(0, Math.round(vv.offsetTop)) : 0;
        if (settledOffset === 0) attemptedScrollReset = false;
        return;
      }

      const offsetBottom = Math.max(0, fullHeight - (height + offsetTop));
      rootEl.style.setProperty("--app-offset-top", `${offsetTop}px`);
      rootEl.style.setProperty("--app-offset-bottom", `${offsetBottom}px`);
    };

    // The keyboard animates without firing an event per frame, so keep measuring for a while.
    const startViewportLoop = (durationMs = 750) => {
      rafUntil = Math.max(rafUntil, performance.now() + durationMs);
      if (rafId !== null) return;
      const tick = () => {
        rafId = null;
        update();
        if (performance.now() < rafUntil) rafId = window.requestAnimationFrame(tick);
      };
      rafId = window.requestAnimationFrame(tick);
    };

    update();
    startViewportLoop(300);

    const onResize = () => {
      attemptedScrollReset = false;
      update();
      startViewportLoop(750);
    };
    const onScroll = () => {
      update();
      startViewportLoop(250);
    };
    const onFocusIn = (ev: FocusEvent) => {
      if (!isEditableElement(ev.target instanceof Element ? ev.target : null)) return;
      attemptedScrollReset = false;
      update();
      startViewportLoop(800);
    };
    const onFocusOut = () => {
      attemptedScrollReset = false;
      update();
      startViewportLoop(750);
    };

    const vv = window.visualViewport;
    vv?.addEventListener("resize", onResize);
    vv?.addEventListener("scroll", onScroll);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("orientationchange", onResize);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);

    return () => {
      stopViewportLoop();
      vv?.removeEventListener("resize", onResize);
      vv?.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("orientationchange", onResize);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
    };
  });
}
