import { useToasts } from "../../app/toasts";
import { useDaemon } from "../../daemon/context";
import { errorMessage } from "../../lib/format";
import { usePaletteCommands } from "../palette/commands";

/** "Refresh PRs" in the command palette; the result shows as a toast. */
export function usePrPaletteCommands(): void {
  const daemon = useDaemon();
  const toasts = useToasts();

  async function refresh() {
    try {
      const targets = daemon.hosts().filter((h) => h.isLocal || daemon.hostStore(h.id) !== null);
      const results = await Promise.all(
        targets.map(async (h) => ({ host: h, res: await daemon.apiFor(h.id).refreshPrs() })),
      );
      const accepted = results.filter((r) => r.res.accepted);
      if (accepted.length === 0) {
        const first = results[0]?.res;
        const wait = first?.retry_after_sec != null ? ` Retry in ${first.retry_after_sec}s.` : "";
        toasts.error(`${first?.error ?? "Refresh is cooling down."}${wait}`);
        return;
      }
      await daemon.refreshPrs();
      const totalChecked = accepted.reduce((acc, r) => acc + r.res.checked.length, 0);
      toasts.push({
        tone: "success",
        tag: "prs_refreshed",
        title: "PRs checked",
        body: `Checked ${totalChecked} PR(s).`,
      });
    } catch (err) {
      toasts.error(errorMessage(err));
    }
  }

  usePaletteCommands(() => [
    {
      id: "action:refresh-prs",
      group: "Actions",
      title: "Refresh PRs",
      subtitle: "Check every watched PR now",
      keywords: "poll sync github check reviews",
      run: () => void refresh(),
    },
  ]);
}
