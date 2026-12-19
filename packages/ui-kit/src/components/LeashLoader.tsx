import { useTheme, type ResolvedTheme } from "../app/theme";
import darkLoader from "../assets/loaders/leash-bark-dark.svg";
import lightLoader from "../assets/loaders/leash-bark-light.svg";

/** Bundled animated bark loaders for both Sable (light) and Black-and-Tan (dark) themes. */
export const LEASH_LOADER_URLS: Record<ResolvedTheme, string> = {
  sable: lightLoader,
  "black-and-tan": darkLoader,
};

export function leashLoaderUrl(theme: ResolvedTheme): string {
  return LEASH_LOADER_URLS[theme];
}

/**
 * The animated barking Pomeranian loader (Sable in light mode, Black-and-Tan in dark mode).
 * Decorative by default; surrounding status text carries the accessible label.
 */
export function LeashLoader(props: { class?: string; theme?: ResolvedTheme }) {
  const theme = useTheme();
  const activeTheme = () => props.theme ?? theme.resolved();

  return (
    <img
      src={leashLoaderUrl(activeTheme())}
      alt=""
      aria-hidden="true"
      data-leash-loader=""
      data-loader-theme={activeTheme()}
      draggable={false}
      class={["shrink-0 select-none object-contain", props.class ?? "h-5 w-5"].join(" ")}
    />
  );
}
