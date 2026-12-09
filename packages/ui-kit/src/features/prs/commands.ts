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
      const res = await daemon.api.refreshPrs();
      if (!res.accepted) {
        const wait = res.retry_after_sec != null ? ` Retry in ${res.retry_after_sec}s.` : "";
        toasts.error(`${res.error ?? "Refresh is cooling down."}${wait}`);
        return;
      }
      await daemon.refreshPrs();
      toasts.push({
        tone: "success",
        tag: "prs_refreshed",
        title: "PRs checked",
        body: `Checked ${res.checked.length} PR(s).`,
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
