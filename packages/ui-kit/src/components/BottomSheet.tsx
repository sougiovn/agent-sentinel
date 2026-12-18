import { Dialog, DialogBackdrop, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/solid";
import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { PhosphorIcon } from "./PhosphorIcon";

export function BottomSheet(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  tall?: boolean;
  /** Fill the visual viewport instead of a bottom sheet, for a focused sub-flow. */
  cover?: boolean;
  footer?: JSX.Element;
  children?: JSX.Element;
}) {
  return (
    <Dialog open={props.open} onOpenChange={(o) => props.onOpenChange(o)}>
      <DialogBackdrop class="fixed inset-0 z-40 bg-black/45 dark:bg-black/75 backdrop-blur-xs" />
      <DialogContent
        data-overlay="sheet"
        // Sized to the visual viewport (useVisualViewport) so the iOS keyboard can't push it off.
        style={
          props.cover
            ? {
                top: "var(--app-offset-top, 0px)",
                height: "var(--app-height, 100dvh)",
              }
            : {
                bottom: "var(--app-offset-bottom, 0px)",
                "max-height": props.tall
                  ? "calc(var(--app-height, 100dvh) * 0.92)"
                  : "calc(var(--app-height, 100dvh) * 0.85)",
              }
        }
        class={[
          "fixed inset-x-0 z-50 mx-auto flex flex-col bg-card shadow-2xl safe-bottom",
          props.cover ? "safe-top max-w-none border-b border-border" : "max-w-2xl rounded-t-2xl border-t border-border",
        ].join(" ")}
      >
        <div class="flex shrink-0 flex-col items-center pt-2.5 pb-1">
          <div class="h-1 w-10 rounded-full bg-border-strong" />
        </div>
        <div class="flex shrink-0 items-start justify-between gap-3 border-b border-border/70 px-4 pt-1 pb-3">
          <div class="min-w-0">
            <DialogTitle class="text-base font-semibold text-foreground">{props.title}</DialogTitle>
            <Show when={props.description}>
              {(desc) => <DialogDescription class="mt-0.5 text-xs text-muted-foreground">{desc()}</DialogDescription>}
            </Show>
          </div>
          <button
            type="button"
            onClick={() => props.onOpenChange(false)}
            class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-secondary text-muted-foreground active:bg-accent"
            aria-label="Close"
          >
            <PhosphorIcon name="x" class="h-4 w-4" />
          </button>
        </div>
        <div class="scroll-touch flex-1 overflow-y-auto px-4 py-3">{props.children}</div>
        <Show when={props.footer}>
          <div class="shrink-0 border-t border-border/70 px-4 py-3">{props.footer}</div>
        </Show>
      </DialogContent>
    </Dialog>
  );
}
