import type { JSX } from "@solidjs/web";
import { Loading } from "solid-js";

/**
 * Boundary for a component loaded with `lazy()`: views other than Sessions and Approvals, the
 * diff viewer and the terminal emulator are split out of the main bundle so the first screen
 * (notably the PWA on a phone) loads less.
 */
export function Deferred(props: { children: JSX.Element }) {
  return (
    <Loading
      fallback={
        <div data-loading="" class="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
          Loading…
        </div>
      }
    >
      {props.children}
    </Loading>
  );
}
