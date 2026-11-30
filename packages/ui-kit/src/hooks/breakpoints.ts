/** Tailwind v4's default breakpoints, in rem as Tailwind writes its media queries. */
export const BREAKPOINTS = { sm: 40, md: 48, lg: 64, xl: 80 } as const;

export type BreakpointName = "base" | keyof typeof BREAKPOINTS;

export function breakpointQuery(name: keyof typeof BREAKPOINTS): string {
  return `(min-width: ${BREAKPOINTS[name]}rem)`;
}

/** The largest breakpoint `widthPx` reaches, assuming the 16px root font size Tailwind assumes. */
export function breakpointFor(widthPx: number, remPx = 16): BreakpointName {
  let name: BreakpointName = "base";
  for (const [bp, rem] of Object.entries(BREAKPOINTS) as Array<[keyof typeof BREAKPOINTS, number]>) {
    if (widthPx >= rem * remPx) name = bp;
  }
  return name;
}
