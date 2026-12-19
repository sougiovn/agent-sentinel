import type { JSX } from "@solidjs/web";
import { Loading } from "solid-js";
import { LeashLoader } from "./LeashLoader";

/**
 * Boundary for a component loaded with `lazy()`: views other than Sessions and Approvals, the
 * diff viewer and the terminal emulator are split out of the main bundle so the first screen
 * (notably the PWA on a phone) loads less.
 */
export function Deferred(props: { children: JSX.Element }) {
  return (
    <Loading
      fallback={
        <div
          data-loading=""
          role="status"
          class="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-xs text-muted-foreground"
        >
          <LeashLoader class="h-16 w-16" />
          <span>Loading…</span>
        </div>
      }
    >
      {props.children}
    </Loading>
  );
}
