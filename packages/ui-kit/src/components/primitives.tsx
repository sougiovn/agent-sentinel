import { Button as SdkButton } from "@ui-sdk/solid";
import type { JSX } from "@solidjs/web";
import type { BadgeVariant } from "../lib/format";

export type ButtonVariant = "default" | "secondary" | "outline" | "ghost" | "destructive" | "success";
export type ButtonSize = "sm" | "md" | "lg" | "icon";

// `hover:` only applies where the device can hover (Tailwind v4), so touch screens get `active:`
// feedback instead and never a stuck hover state.
const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  default: "bg-action text-action-foreground hover:bg-action-hover active:bg-action-hover shadow-xs",
  secondary: "bg-secondary text-secondary-foreground hover:bg-accent active:bg-accent border border-border",
  outline: "border border-border bg-transparent text-foreground hover:bg-accent hover:text-accent-foreground active:bg-accent",
  ghost: "bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground active:bg-accent active:text-foreground",
  destructive: "bg-status-error text-white hover:bg-status-error/90 active:bg-status-error/85",
  success: "bg-status-running text-white hover:bg-status-running/90 active:bg-status-running/85",
};

// Touch screens get the larger hit targets the PWA used.
const BUTTON_SIZES: Record<ButtonSize, string> = {
  sm: "h-7 px-2.5 text-xs gap-1.5 pointer-coarse:h-8",
  md: "h-8 px-3 text-xs font-medium gap-1.5 pointer-coarse:h-10 pointer-coarse:px-3.5 pointer-coarse:text-sm",
  lg: "h-9 px-4 text-sm font-semibold gap-2 pointer-coarse:h-11",
  icon: "h-7 w-7 p-0 pointer-coarse:h-10 pointer-coarse:w-10",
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
        "inline-flex items-center justify-center rounded-md pointer-coarse:rounded-lg font-medium transition-colors cursor-pointer shrink-0 select-none touch-manipulation",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
        "disabled:pointer-events-none disabled:opacity-50 data-[pending]:opacity-60",
        BUTTON_VARIANTS[props.variant ?? "default"],
        BUTTON_SIZES[props.size ?? "md"],
        props.class ?? "",
      ].join(" ")}
    >
      {props.children}
    </SdkButton>
  );
}

const BADGE_VARIANTS: Record<BadgeVariant, string> = {
  default: "bg-action/15 text-action border-action/30",
  secondary: "bg-muted text-muted-foreground border-border",
  success: "bg-status-running/15 text-status-running border-status-running/30",
  warning: "bg-status-waiting/15 text-status-waiting border-status-waiting/35",
  destructive: "bg-status-error/15 text-status-error border-status-error/30",
  info: "bg-accent-gold-soft text-action border-accent-gold/40",
};

export function Badge(props: { variant?: BadgeVariant; class?: string; title?: string; children?: JSX.Element }) {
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

// iOS Safari zooms into inputs under 16px, so the small text is for mouse-driven screens only.
export const INPUT_CLS =
  "w-full rounded-md pointer-coarse:rounded-lg border border-input bg-background px-2.5 py-1.5 pointer-coarse:px-3 pointer-coarse:py-2 text-[16px] leading-snug pointer-fine:text-xs text-foreground placeholder:text-ink-muted focus:outline-none focus:ring-2 focus:ring-ring/60 disabled:opacity-50";

export const TEXTAREA_CLS =
  "w-full rounded-md pointer-coarse:rounded-lg border border-input bg-background px-2.5 py-2 pointer-coarse:px-3 text-[16px] leading-snug pointer-fine:text-xs text-foreground placeholder:text-ink-muted focus:outline-none focus:ring-2 focus:ring-ring/60 disabled:opacity-50";

// Bare header controls match the chat topbar actions trigger: transparent background,
// 36px square hit area, and text-color-only hover feedback.
export const TOPBAR_CONTROL_CLS =
  "inline-flex h-9 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-lg bg-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:h-10";

export const TOPBAR_ICON_BUTTON_CLS = `${TOPBAR_CONTROL_CLS} w-9 pointer-coarse:w-10`;
