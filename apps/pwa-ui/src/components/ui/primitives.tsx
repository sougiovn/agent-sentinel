import {
  Button as SdkButton,
  Dialog,
  DialogBackdrop,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/solid";
import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";

export type ButtonVariant =
  | "default"
  | "secondary"
  | "outline"
  | "ghost"
  | "destructive"
  | "success";
export type ButtonSize = "sm" | "md" | "lg" | "icon";

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  default: "bg-primary text-primary-foreground active:bg-primary/85 shadow-xs",
  secondary:
    "bg-secondary text-secondary-foreground active:bg-secondary/75 border border-border",
  outline:
    "border border-border bg-transparent text-foreground active:bg-accent",
  ghost: "bg-transparent text-muted-foreground active:bg-accent active:text-foreground",
  destructive: "bg-red-600 text-white active:bg-red-700",
  success: "bg-emerald-600 text-white active:bg-emerald-700",
};

const BUTTON_SIZES: Record<ButtonSize, string> = {
  sm: "min-h-8 px-2.5 text-xs gap-1.5",
  md: "min-h-10 px-3.5 text-sm font-medium gap-1.5",
  lg: "min-h-11 px-4 text-sm font-semibold gap-2",
  icon: "h-10 w-10 p-0",
};

export function UiButton(props: {
  variant?: ButtonVariant;
  size?: ButtonSize;
  class?: string;
  disabled?: boolean;
  title?: string;
  type?: "button" | "submit" | "reset";
  onClick?: (e: MouseEvent) => unknown;
  children?: JSX.Element;
}) {
  return (
    <SdkButton
      type={props.type ?? "button"}
      disabled={props.disabled}
      title={props.title}
      onClick={(e) => props.onClick?.(e)}
      class={[
        "inline-flex items-center justify-center rounded-lg font-medium transition-colors cursor-pointer shrink-0 select-none touch-manipulation",
        "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        "disabled:pointer-events-none disabled:opacity-45 data-[pending]:opacity-60",
        BUTTON_VARIANTS[props.variant ?? "default"],
        BUTTON_SIZES[props.size ?? "md"],
        props.class ?? "",
      ].join(" ")}
    >
      {props.children}
    </SdkButton>
  );
}

export type BadgeVariant =
  | "default"
  | "secondary"
  | "success"
  | "warning"
  | "destructive"
  | "info";

const BADGE_VARIANTS: Record<BadgeVariant, string> = {
  default: "bg-primary/15 text-primary border-primary/25",
  secondary: "bg-secondary text-muted-foreground border-border",
  success: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30",
  warning: "bg-amber-500/15 text-amber-400 border-amber-500/30",
  destructive: "bg-red-500/15 text-red-400 border-red-500/30",
  info: "bg-sky-500/15 text-sky-400 border-sky-500/30",
};

export function Badge(props: {
  variant?: BadgeVariant;
  class?: string;
  title?: string;
  children?: JSX.Element;
}) {
  return (
    <span
      title={props.title}
      class={[
        "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium leading-none shrink-0",
        BADGE_VARIANTS[props.variant ?? "secondary"],
        props.class ?? "",
      ].join(" ")}
    >
      {props.children}
    </span>
  );
}

// CRITICAL for iOS Safari: text-[16px] prevents auto-zoom on focus
export const INPUT_CLS =
  "w-full rounded-lg border border-input bg-background px-3 py-2 text-[16px] leading-snug text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50";

export const TEXTAREA_CLS =
  "w-full rounded-lg border border-input bg-background px-3 py-2 text-[16px] leading-snug text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50";

export function BottomSheet(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  tall?: boolean;
  children?: JSX.Element;
}) {
  return (
    <Dialog open={props.open} onOpenChange={(o) => props.onOpenChange(o)}>
      <DialogBackdrop class="fixed inset-0 z-40 bg-black/75 backdrop-blur-xs" />
      <DialogContent
        style={{
          bottom: "var(--app-offset-bottom, 0px)",
          "max-height": props.tall
            ? "calc(var(--app-height, 100dvh) * 0.92)"
            : "calc(var(--app-height, 100dvh) * 0.85)",
        }}
        class="fixed inset-x-0 z-50 flex flex-col rounded-t-2xl border-t border-border bg-card shadow-2xl safe-bottom max-w-2xl mx-auto"
      >
        <div class="flex flex-col items-center pt-2.5 pb-1 shrink-0">
          <div class="h-1 w-10 rounded-full bg-zinc-700" />
        </div>
        <div class="flex items-start justify-between gap-3 border-b border-border/70 px-4 pb-3 pt-1 shrink-0">
          <div class="min-w-0">
            <DialogTitle class="text-base font-semibold text-foreground">
              {props.title}
            </DialogTitle>
            <Show when={props.description}>
              {(desc) => (
                <DialogDescription class="mt-0.5 text-xs text-muted-foreground">
                  {desc()}
                </DialogDescription>
              )}
            </Show>
          </div>
          <button
            type="button"
            onClick={() => props.onOpenChange(false)}
            class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-secondary text-muted-foreground active:bg-accent"
            aria-label="Close"
          >
            ✕
          </button>
        </div>
        <div class="flex-1 overflow-y-auto scroll-touch px-4 py-3">
          {props.children}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function SideDrawer(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children?: JSX.Element;
}) {
  let swipeStartX = 0;
  let swipeStartY = 0;

  return (
    <Dialog open={props.open} onOpenChange={(o) => props.onOpenChange(o)}>
      <DialogBackdrop class="fixed inset-0 z-40 bg-black/75 backdrop-blur-xs animate-backdrop-fade-in" />
      <DialogContent
        style={{
          top: "var(--app-offset-top, 0px)",
          height: "var(--app-height, 100dvh)",
        }}
        class="fixed right-0 z-50 flex w-[min(86vw,340px)] flex-col border-l border-border bg-card shadow-2xl safe-top safe-bottom safe-right animate-drawer-in-right"
      >
        <div
          class="flex h-full min-h-0 flex-col"
          onTouchStart={(e) => {
            const t = e.touches[0];
            if (!t) return;
            swipeStartX = t.clientX;
            swipeStartY = t.clientY;
          }}
          onTouchEnd={(e) => {
            const t = e.changedTouches[0];
            if (!t) return;
            const dx = t.clientX - swipeStartX;
            const dy = Math.abs(t.clientY - swipeStartY);
            if (dx > 72 && dy < 48) {
              props.onOpenChange(false);
            }
          }}
        >
          <div class="flex items-start justify-between gap-3 border-b border-border/70 px-4 py-3 shrink-0">
            <div class="min-w-0">
              <DialogTitle class="text-base font-semibold text-foreground">
                {props.title}
              </DialogTitle>
              <Show when={props.description}>
                {(desc) => (
                  <DialogDescription class="mt-0.5 truncate text-xs text-muted-foreground">
                    {desc()}
                  </DialogDescription>
                )}
              </Show>
            </div>
            <button
              type="button"
              onClick={() => props.onOpenChange(false)}
              class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-secondary text-muted-foreground active:bg-accent cursor-pointer touch-manipulation"
              aria-label="Close"
            >
              ✕
            </button>
          </div>
          <div class="flex-1 min-h-0 overflow-y-auto scroll-touch px-4 py-3">
            {props.children}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
