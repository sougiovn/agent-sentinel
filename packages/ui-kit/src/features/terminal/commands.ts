import { usePaletteCommands, type PaletteCommand } from "../palette/commands";
import { useTerminalController } from "./controller";

/** New shell, and one entry per open terminal. */
export function useTerminalPaletteCommands(): void {
  const terminals = useTerminalController();
  usePaletteCommands(() => {
    const list: PaletteCommand[] = [
      {
        id: "action:new-shell",
        group: "Actions",
        title: "New shell",
        subtitle: "Open a terminal in your home directory",
        keywords: "terminal pty shell spawn launch",
        run: () => void terminals.spawn(),
      },
    ];
    for (const t of terminals.terminals()) {
      list.push({
        id: `terminal:${t.id}`,
        group: "Terminals",
        title: t.title || t.id.slice(0, 8),
        subtitle: t.cwd,
        badge: t.running ? "running" : "exited",
        badgeVariant: t.running ? "success" : "secondary",
        keywords: `terminal shell pty ${t.id}`,
        run: () => terminals.open(t.id),
      });
    }
    return list;
  });
}
