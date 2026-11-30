import { createContext, createMemo, createSignal, onSettled, useContext, type Accessor } from "solid-js";
import type { BadgeVariant } from "../../lib/format";

export interface PaletteCommand {
  /** Unique across all sources, e.g. `session:<id>`. */
  id: string;
  /** Heading the command is listed under ("Actions", "Views", "Sessions", …). */
  group: string;
  title: string;
  subtitle?: string;
  badge?: string;
  badgeVariant?: BadgeVariant;
  /** Extra words the search matches. */
  keywords?: string;
  run(): void;
}

/** Groups listed in this order; any other group follows, in the order it first appears. */
export const PALETTE_GROUP_ORDER = ["Actions", "Views", "Sessions", "Rooms", "Hosts"];

/** Every whitespace-separated term must appear in the group, title, subtitle or keywords. */
export function filterCommands(commands: PaletteCommand[], query: string): PaletteCommand[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matched =
    terms.length === 0
      ? commands
      : commands.filter((c) => {
          const hay = `${c.group} ${c.title} ${c.subtitle ?? ""} ${c.keywords ?? ""}`.toLowerCase();
          return terms.every((t) => hay.includes(t));
        });
  const order = (g: string) => {
    const i = PALETTE_GROUP_ORDER.indexOf(g);
    return i >= 0 ? i : PALETTE_GROUP_ORDER.length;
  };
  // Stable: commands keep their order within a group.
  return matched
    .map((c, i) => ({ c, i }))
    .sort((a, b) => order(a.c.group) - order(b.c.group) || a.i - b.i)
    .map(({ c }) => c);
}

export interface CommandPaletteController {
  isOpen: Accessor<boolean>;
  open(): void;
  close(): void;
  toggle(): void;
  setOpen(open: boolean): void;
  /** Adds a source of commands; returns its removal. */
  register(source: () => PaletteCommand[]): () => void;
  commands: Accessor<PaletteCommand[]>;
}

export function createCommandPalette(): CommandPaletteController {
  const [isOpen, setIsOpen] = createSignal(false);
  const [sources, setSources] = createSignal<Array<() => PaletteCommand[]>>([]);
  // The latest registration of an id wins: a component mounted twice (e.g. a JSX prop read twice)
  // leaves the earlier copy registered, and the later one is the one on screen.
  const commands = createMemo(() => {
    const byId = new Map<string, PaletteCommand>();
    for (const source of sources()) for (const cmd of source()) byId.set(cmd.id, cmd);
    return [...byId.values()];
  });
  return {
    isOpen,
    open: () => void setIsOpen(true),
    close: () => void setIsOpen(false),
    toggle: () => void setIsOpen((v) => !v),
    setOpen: (open) => void setIsOpen(open),
    register(source) {
      setSources((prev) => [...prev, source]);
      return () => void setSources((prev) => prev.filter((s) => s !== source));
    },
    commands,
  };
}

export const CommandPaletteContext = createContext<CommandPaletteController | null>(null);

/** The app's palette, or null outside a `<CommandPaletteProvider>`. */
export function useCommandPalette(): CommandPaletteController | null {
  return useContext(CommandPaletteContext);
}

/** Contributes commands while the calling component is mounted; a no-op without a palette. */
export function usePaletteCommands(source: () => PaletteCommand[]): void {
  const palette = useCommandPalette();
  if (!palette) return;
  // Signals can't be written while a component renders, so register once it has mounted.
  onSettled(() => palette.register(source));
}
