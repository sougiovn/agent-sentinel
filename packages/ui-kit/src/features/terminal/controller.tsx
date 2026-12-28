import { createContext, createMemo, useContext, type Accessor } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useNavigation } from "../../app/navigation";
import { createRouteSelection, type RouteSelection } from "../../app/route-selection";
import { useToasts } from "../../app/toasts";
import { useDaemon } from "../../daemon/context";
import type { CreateTerminalBody } from "../../daemon/endpoints";
import type { TerminalSummary } from "../../daemon/generated/protocol";
import { normalizeHostId, type WithHost } from "../../daemon/hosts";
import { removeTerminal, upsertTerminal } from "../../daemon/state";

export type SpawnTerminalRequest = Partial<CreateTerminalBody> & { hostId?: string };

/** Coordinates open terminals across all hosts, URL selection (`#/terminals/{id}`), spawning and killing. */
export interface TerminalController {
  terminals: Accessor<WithHost<TerminalSummary>[]>;
  /** The selected terminal id in the Terminals view, if any. */
  selectedId: Accessor<string | null>;
  /** The host owning the selected terminal. */
  selectedHost: Accessor<string>;
  /** The selected terminal summary while it still exists in the daemon store. */
  active: Accessor<WithHost<TerminalSummary> | null>;
  /** Opens the Terminals view, selecting `id` on `hostId` when given. */
  open(id?: string | null, hostId?: string): void;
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
  kill(id: string, hostId?: string): Promise<void>;
}

export function createTerminalController(): TerminalController {
  const daemon = useDaemon();
  const toasts = useToasts();
  const nav = useNavigation();
  const selection = createRouteSelection("terminals");

  const terminals = daemon.allTerminals;
  const active = createMemo(() => {
    const id = selection.selected();
    if (!id) return null;
    const hostId = selection.selectedHost();
    return terminals().find((t) => t.id === id && t.hostId === hostId) ?? null;
  });

  const controller: TerminalController = {
    terminals,
    selectedId: selection.selected,
    selectedHost: selection.selectedHost,
    active,
    open(id, hostId) {
      if (id) selection.select(id, { hostId, replace: selection.selected() !== null });
      else nav.navigate("terminals");
    },
    select: selection.select,
    back: selection.back,
    syncHash: selection.syncHash,
    async spawn(request = {}) {
      const { hostId, ...body } = request;
      const hid = normalizeHostId(hostId);
      try {
        const term = await daemon.apiFor(hid).createTerminal({
          ...body,
          cwd: body.cwd ?? "~",
        });
        daemon.update((d) => upsertTerminal(d, term, "start"), hid);
        controller.open(term.id, hid);
        return term;
      } catch (err) {
        toasts.error(err instanceof Error ? err.message : String(err));
        return null;
      }
    },
    async kill(id, hostId) {
      const hid = normalizeHostId(hostId);
      try {
        await daemon.apiFor(hid).killTerminal(id);
        daemon.update((d) => removeTerminal(d, id), hid);
        if (selection.selected() === id && selection.selectedHost() === hid && nav.view() === "terminals") {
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
