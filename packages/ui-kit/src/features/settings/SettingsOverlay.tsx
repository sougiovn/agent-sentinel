import { Dialog, DialogBackdrop, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/solid";
import { Show } from "solid-js";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { useSettings } from "../context";
import { SettingsView } from "./SettingsView";

/**
 * Large centered settings modal for wide viewports (desktop app and wide browser windows).
 * Narrow screens keep Settings as a full-screen page under "More".
 */
export function SettingsOverlay() {
  const bp = useBreakpoint();
  const settings = useSettings();
  const open = () => bp.isWide() && settings.isOpen();

  function close() {
    // Blur an active input/textarea inside the modal first so valid edits commit on Esc/close
    // while invalid ones remain blocked by field validation.
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (active instanceof HTMLElement && active.closest('[data-overlay="settings"]')) {
      active.blur();
    }
    settings.close();
  }

  return (
    <Show when={bp.isWide()}>
      <Dialog
        open={open()}
        onOpenChange={(next) => {
          if (!next) close();
        }}
      >
        <DialogBackdrop class="fixed inset-0 z-40 bg-black/45 dark:bg-black/70 backdrop-blur-xs" />
        <DialogContent
          data-overlay="settings"
          class="fixed left-1/2 top-1/2 z-50 flex h-[min(88vh,820px)] w-[min(92vw,1080px)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl"
        >
          <DialogTitle class="sr-only">Settings</DialogTitle>
          <DialogDescription class="sr-only">Configure Leash daemon settings, presets, agents, remotes and JSON</DialogDescription>
          <Show when={open()}>
            <SettingsView
              mode="modal"
              initialGroup={settings.initialGroup()}
              initialHostId={settings.initialHostId()}
              onClose={close}
            />
          </Show>
        </DialogContent>
      </Dialog>
    </Show>
  );
}
