import { Button as SdkButton } from "@ui-sdk/solid";
import type { JSX } from "@solidjs/web";
import type { BadgeVariant } from "../lib/format";

export type ButtonVariant = "default" | "secondary" | "outline" | "ghost" | "destructive" | "success";
export type ButtonSize = "sm" | "md" | "lg" | "icon";

// `hover:` only applies where the device can hover (Tailwind v4), so touch screens get `active:`
// feedback instead and never a stuck hover state.
const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  default: "bg-primary text-primary-foreground hover:bg-primary/90 active:bg-primary/85 shadow-xs",
  secondary: "bg-secondary text-secondary-foreground hover:bg-secondary/80 active:bg-secondary/75 border border-border",
  outline: "border border-border bg-transparent text-foreground hover:bg-accent hover:text-accent-foreground active:bg-accent",
  ghost: "bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground active:bg-accent active:text-foreground",
  destructive: "bg-destructive/90 text-destructive-foreground hover:bg-destructive active:bg-red-700",
  success: "bg-emerald-600 text-white hover:bg-emerald-600/90 active:bg-emerald-700",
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
        "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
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
  default: "bg-primary/15 text-primary border-primary/25",
  secondary: "bg-secondary text-muted-foreground border-border",
  success: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30",
  warning: "bg-amber-500/15 text-amber-400 border-amber-500/30",
  destructive: "bg-red-500/15 text-red-400 border-red-500/30",
  info: "bg-sky-500/15 text-sky-400 border-sky-500/30",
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
  "w-full rounded-md pointer-coarse:rounded-lg border border-input bg-background px-2.5 py-1.5 pointer-coarse:px-3 pointer-coarse:py-2 text-[16px] leading-snug pointer-fine:text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50";

export const TEXTAREA_CLS =
  "w-full rounded-md pointer-coarse:rounded-lg border border-input bg-background px-2.5 py-2 pointer-coarse:px-3 text-[16px] leading-snug pointer-fine:text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50";
