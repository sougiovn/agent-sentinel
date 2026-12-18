import type { JSX } from "@solidjs/web";

export interface KbdProps {
  class?: string;
  children?: JSX.Element;
}

/**
 * Keyboard keycap badge replicating shadcn/ui's Base `Kbd` component.
 */
export function Kbd(props: KbdProps) {
  return (
    <kbd
      data-slot="kbd"
      class={[
        "pointer-events-none inline-flex h-5 w-fit min-w-5 items-center justify-center gap-1 rounded-sm bg-muted dark:bg-surface-elevated px-1 font-sans text-xs font-medium text-muted-foreground select-none",
        "[&_svg:not([class*='size-'])]:size-3",
        "[[data-slot=tooltip-content]_&]:bg-background/20 [[data-slot=tooltip-content]_&]:text-background dark:[[data-slot=tooltip-content]_&]:bg-background/10",
        props.class ?? "",
      ].join(" ")}
    >
      {props.children}
    </kbd>
  );
}

/**
 * Groups multiple `<Kbd>` keys belonging to the same shortcut chord.
 */
export function KbdGroup(props: KbdProps) {
  return (
    <span
      data-slot="kbd-group"
      class={["inline-flex items-center gap-1", props.class ?? ""].join(" ")}
    >
      {props.children}
    </span>
  );
}
