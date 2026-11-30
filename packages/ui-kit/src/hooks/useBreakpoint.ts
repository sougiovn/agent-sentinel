import type { Accessor } from "solid-js";
import { breakpointQuery, type BreakpointName } from "./breakpoints";
import { useMediaQuery } from "./useMediaQuery";

export interface Breakpoint {
  sm: Accessor<boolean>;
  md: Accessor<boolean>;
  lg: Accessor<boolean>;
  xl: Accessor<boolean>;
  /** Sidebar + side-by-side layouts: Tailwind's `lg` and up. */
  isWide: Accessor<boolean>;
  name: Accessor<BreakpointName>;
}

export function useBreakpoint(): Breakpoint {
  const sm = useMediaQuery(breakpointQuery("sm"));
  const md = useMediaQuery(breakpointQuery("md"));
  const lg = useMediaQuery(breakpointQuery("lg"));
  const xl = useMediaQuery(breakpointQuery("xl"));
  return {
    sm,
    md,
    lg,
    xl,
    isWide: lg,
    name: () => (xl() ? "xl" : lg() ? "lg" : md() ? "md" : sm() ? "sm" : "base"),
  };
}
