import { createSignal, onCleanup, type Accessor } from "solid-js";

export function useMediaQuery(query: string): Accessor<boolean> {
  if (typeof window === "undefined" || !window.matchMedia) return () => false;
  const mql = window.matchMedia(query);
  const [matches, setMatches] = createSignal(mql.matches);
  const onChange = (e: MediaQueryListEvent) => setMatches(e.matches);
  mql.addEventListener("change", onChange);
  onCleanup(() => mql.removeEventListener("change", onChange));
  return matches;
}
