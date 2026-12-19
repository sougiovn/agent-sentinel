import { createContext, createMemo, useContext, type Accessor } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useNavigation } from "../../app/navigation";
import { createRouteSelection, type RouteSelection } from "../../app/route-selection";
import { useToasts } from "../../app/toasts";
import { useDaemon } from "../../daemon/context";
import type { CreateTerminalBody } from "../../daemon/endpoints";
import type { TerminalSummary } from "../../daemon/generated/protocol";
import { removeTerminal, upsertTerminal } from "../../daemon/state";

export type SpawnTerminalRequest = Partial<CreateTerminalBody>;

/** Coordinates open terminals, URL selection (`#/terminals/{id}`), spawning and killing. */
export interface TerminalController {
  terminals: Accessor<TerminalSummary[]>;
  /** The selected terminal id in the Terminals view, if any. */
  selectedId: Accessor<string | null>;
  /** The selected terminal summary while it still exists in the daemon store. */
  active: Accessor<TerminalSummary | null>;
  /** Opens the Terminals view, selecting `id` when given. */
  open(id?: string | null): void;
  /** Selects a terminal (or `null` for the list) and updates `#/terminals`. */
  select: RouteSelection["select"];
  /** Goes back to the terminal list (pops history on narrow screens). */
  back: RouteSelection["back"];
  /** Syncs the URL hash to the current terminal selection. */
  syncHash: RouteSelection["syncHash"];
  /**
   * Starts a shell in `$HOME` (`~`) unless a `cwd` is explicitly provided, and opens it in the
   * Terminals view. Errors become a toast and resolve to null.
   */
  spawn(request?: SpawnTerminalRequest): Promise<TerminalSummary | null>;
  kill(id: string): Promise<void>;
}

export function createTerminalController(): TerminalController {
  const daemon = useDaemon();
  const toasts = useToasts();
  const nav = useNavigation();
  const selection = createRouteSelection("terminals");

  const terminals = () => daemon.state.terminals;
  const active = createMemo(() => {
    const id = selection.selected();
    if (!id) return null;
    return terminals().find((t) => t.id === id) ?? null;
  });

  const controller: TerminalController = {
    terminals,
    selectedId: selection.selected,
    active,
    open(id) {
      if (id) selection.select(id, { replace: selection.selected() !== null });
      else nav.navigate("terminals");
    },
    select: selection.select,
    back: selection.back,
    syncHash: selection.syncHash,
    async spawn(request = {}) {
      try {
        const term = await daemon.api.createTerminal({
          ...request,
          cwd: request.cwd ?? "~",
        });
        daemon.update((d) => upsertTerminal(d, term, "start"));
        controller.open(term.id);
        return term;
      } catch (err) {
        toasts.error(err instanceof Error ? err.message : String(err));
        return null;
      }
    },
    async kill(id) {
      try {
        await daemon.api.killTerminal(id);
        daemon.update((d) => removeTerminal(d, id));
        if (selection.selected() === id && nav.view() === "terminals") {
          selection.select(null, { replace: true });
        }
      } catch (err) {
        toasts.error(err instanceof Error ? err.message : String(err));
      }
    },
  };
  return controller;
}

export const TerminalControllerContext = createContext<TerminalController>();

/** Goes inside `LeashProviders`, above the shell, so views, breadcrumbs and the palette share it. */
export function TerminalControllerProvider(props: { children?: JSX.Element }) {
  const controller = createTerminalController();
  return <TerminalControllerContext value={controller}>{props.children}</TerminalControllerContext>;
}

export function useTerminalController(): TerminalController {
  return useContext(TerminalControllerContext);
}

/** Safe accessor for shared shell components that may also be mounted without `TerminalControllerProvider`. */
export function optionalTerminalController(): TerminalController | null {
  try {
    return useContext(TerminalControllerContext) ?? null;
  } catch {
    return null;
  }
}
