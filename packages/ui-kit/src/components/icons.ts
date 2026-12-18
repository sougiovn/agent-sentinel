import sable24 from "../assets/icons/sable/in-app-24x24.png";
import sable32 from "../assets/icons/sable/in-app-32x32.png";
import sable48 from "../assets/icons/sable/in-app-48x48.png";
import sable64 from "../assets/icons/sable/in-app-64x64.png";
import sable128 from "../assets/icons/sable/in-app-128x128.png";
import sableFavicon from "../assets/icons/sable/favicon-32x32.png";
import blackAndTan24 from "../assets/icons/black-and-tan/in-app-24x24.png";
import blackAndTan32 from "../assets/icons/black-and-tan/in-app-32x32.png";
import blackAndTan48 from "../assets/icons/black-and-tan/in-app-48x48.png";
import blackAndTan64 from "../assets/icons/black-and-tan/in-app-64x64.png";
import blackAndTan128 from "../assets/icons/black-and-tan/in-app-128x128.png";
import blackAndTanFavicon from "../assets/icons/black-and-tan/favicon-32x32.png";

export type AppIconTheme = "sable" | "black-and-tan";
export type AppIconSize = 24 | 32 | 48 | 64 | 128;

export interface AppIconSet {
  24: string;
  32: string;
  48: string;
  64: string;
  128: string;
  favicon: string;
}

/** Bundled Leash app icons for both Sable (light) and Black-and-Tan (dark) themes. */
export const APP_ICONS: Record<AppIconTheme, AppIconSet> = {
  sable: {
    24: sable24,
    32: sable32,
    48: sable48,
    64: sable64,
    128: sable128,
    favicon: sableFavicon,
  },
  "black-and-tan": {
    24: blackAndTan24,
    32: blackAndTan32,
    48: blackAndTan48,
    64: blackAndTan64,
    128: blackAndTan128,
    favicon: blackAndTanFavicon,
  },
};

export function appIconUrl(theme: AppIconTheme, size: AppIconSize = 64): string {
  return APP_ICONS[theme][size];
}
