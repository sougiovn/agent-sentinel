import { Button as SdkButton } from "@ui-sdk/solid";
import type { JSX } from "@solidjs/web";
import type { BadgeVariant } from "@sentinel/ui-kit/lib";
import { usePlatform } from "@sentinel/ui-kit/platform";

export type ButtonVariant = "default" | "secondary" | "outline" | "ghost" | "destructive";
export type ButtonSize = "sm" | "md" | "icon";

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  default:
    "bg-primary text-primary-foreground hover:bg-primary/90 shadow-xs",
  secondary:
    "bg-secondary text-secondary-foreground hover:bg-secondary/80 border border-border",
  outline:
    "border border-border bg-transparent text-foreground hover:bg-accent hover:text-accent-foreground",
  ghost:
    "bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground",
  destructive:
    "bg-destructive/90 text-destructive-foreground hover:bg-destructive",
};

const BUTTON_SIZES: Record<ButtonSize, string> = {
  sm: "h-7 px-2.5 text-xs gap-1.5",
  md: "h-8 px-3 text-xs font-medium gap-1.5",
  icon: "h-7 w-7 p-0",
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
        "inline-flex items-center justify-center rounded-md font-medium transition-colors cursor-pointer shrink-0",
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

/** Opens `href` through the platform: a Tauri webview ignores `target="_blank"`. */
export function ExternalLink(props: { href: string; class?: string; children?: JSX.Element }) {
  const platform = usePlatform();
  return (
    <a
      href={props.href}
      class={props.class}
      onClick={(e) => {
        e.preventDefault();
        platform.openExternal(props.href);
      }}
    >
      {props.children}
    </a>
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

export const INPUT_CLS =
  "w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50";

export const TEXTAREA_CLS =
  "w-full rounded-md border border-input bg-background px-2.5 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50";
