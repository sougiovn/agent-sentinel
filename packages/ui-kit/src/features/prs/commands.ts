import { useToasts } from "../../app/toasts";
import { useDaemon } from "../../daemon/context";
import { errorMessage } from "../../lib/format";
import { usePaletteCommands } from "../palette/commands";

/** "Refresh PRs and tickets" in the command palette; the result shows as a toast. */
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
      await Promise.all([daemon.refreshPrs(), daemon.refreshTickets()]);
      toasts.push({
        tone: "success",
        tag: "prs_refreshed",
        title: "PRs and tickets checked",
        body: `Checked ${res.checked.length} PR(s) and ${res.tickets.length} ticket(s).`,
      });
    } catch (err) {
      toasts.error(errorMessage(err));
    }
  }

  usePaletteCommands(() => [
    {
      id: "action:refresh-prs",
      group: "Actions",
      title: "Refresh PRs and tickets",
      subtitle: "Check every watched PR and ticket now",
      keywords: "poll sync github jira check reviews",
      run: () => void refresh(),
    },
  ]);
}
