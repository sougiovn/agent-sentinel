import { useTheme, type ResolvedTheme } from "../app/theme";
import { appIconUrl, type AppIconSize } from "./icons";

/**
 * The app icon (Sable in light mode, Black-and-Tan in dark mode). Decorative by default.
 */
export function SentinelIcon(props: { class?: string; theme?: ResolvedTheme; size?: AppIconSize }) {
  const theme = useTheme();
  const activeTheme = () => props.theme ?? theme.resolved();
  const src = () => appIconUrl(activeTheme(), props.size ?? 64);

  return (
    <img
      src={src()}
      alt=""
      aria-hidden="true"
      data-sentinel-icon=""
      data-icon-theme={activeTheme()}
      draggable={false}
      class={["shrink-0 select-none rounded-[22.5%]", props.class ?? "h-4 w-4"].join(" ")}
    />
  );
}
