import { usePaletteCommands, type PaletteCommand } from "../palette/commands";
import { useTerminalDrawer } from "./controller";

/** New shell, show/hide the drawer, and one entry per open terminal. */
export function useTerminalPaletteCommands(): void {
  const drawer = useTerminalDrawer();
  usePaletteCommands(() => {
    const list: PaletteCommand[] = [
      {
        id: "action:new-shell",
        group: "Actions",
        title: "New shell",
        subtitle: "Open a terminal in the selected session's folder",
        keywords: "terminal pty shell spawn launch",
        run: () => void drawer.spawn(),
      },
      {
        id: "action:toggle-terminal",
        group: "Actions",
        title: drawer.isOpen() ? "Hide terminals" : "Show terminals",
        subtitle: `${drawer.terminals().length} open`,
        keywords: "terminal drawer toggle pty",
        run: () => drawer.toggle(),
      },
    ];
    for (const t of drawer.terminals()) {
      list.push({
        id: `terminal:${t.id}`,
        group: "Terminals",
        title: t.title || t.id.slice(0, 8),
        subtitle: t.cwd,
        badge: t.running ? "running" : "exited",
        badgeVariant: t.running ? "success" : "secondary",
        keywords: `terminal shell pty ${t.id}`,
        run: () => drawer.show(t.id),
      });
    }
    return list;
  });
}
