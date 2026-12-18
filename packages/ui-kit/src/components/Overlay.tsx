import { Dialog, DialogBackdrop, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/solid";
import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useBreakpoint } from "../hooks/useBreakpoint";
import { BottomSheet } from "./BottomSheet";
import { PhosphorIcon } from "./PhosphorIcon";

export type OverlaySize = "sm" | "md" | "lg" | "xl";

const DIALOG_WIDTH: Record<OverlaySize, string> = {
  sm: "max-w-sm",
  md: "max-w-lg",
  lg: "max-w-2xl",
  xl: "max-w-4xl",
};

export interface OverlayProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  /** Dialog width on wide screens. */
  size?: OverlaySize;
  /** Let the sheet take more of a phone screen. */
  tall?: boolean;
  /** On narrow screens, fill the visual viewport instead of a bottom sheet. */
  cover?: boolean;
  footer?: JSX.Element;
  children?: JSX.Element;
}

/** A centered dialog on wide screens, a bottom sheet on narrow ones. */
export function Overlay(props: OverlayProps) {
  const bp = useBreakpoint();
  return (
    <Show
      when={bp.isWide()}
      fallback={
        <BottomSheet
          open={props.open}
          onOpenChange={props.onOpenChange}
          title={props.title}
          description={props.description}
          tall={props.tall}
          cover={props.cover}
          footer={props.footer}
        >
          {props.children}
        </BottomSheet>
      }
    >
      <Dialog open={props.open} onOpenChange={(o) => props.onOpenChange(o)}>
        <DialogBackdrop class="fixed inset-0 z-40 bg-black/45 dark:bg-black/70 backdrop-blur-xs" />
        <DialogContent
          data-overlay="dialog"
          class={[
            "fixed left-1/2 top-1/2 z-50 flex max-h-[85vh] w-full -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg border border-border bg-popover shadow-xl",
            DIALOG_WIDTH[props.size ?? "md"],
          ].join(" ")}
        >
          <div class="flex shrink-0 items-start justify-between gap-3 border-b border-border px-5 py-3">
            <div class="min-w-0">
              <DialogTitle class="text-sm font-semibold text-foreground">{props.title}</DialogTitle>
              <Show when={props.description}>
                {(desc) => <DialogDescription class="mt-0.5 text-xs text-muted-foreground">{desc()}</DialogDescription>}
              </Show>
            </div>
            <button
              type="button"
              onClick={() => props.onOpenChange(false)}
              class="rounded px-1.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
              aria-label="Close"
            >
              <PhosphorIcon name="x" class="h-4 w-4" />
            </button>
          </div>
          <div class="min-h-0 flex-1 overflow-y-auto px-5 py-4">{props.children}</div>
          <Show when={props.footer}>
            <div class="flex shrink-0 justify-end gap-2 border-t border-border px-5 py-3">{props.footer}</div>
          </Show>
        </DialogContent>
      </Dialog>
    </Show>
  );
}
