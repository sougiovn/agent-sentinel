import { createContext, createMemo, createSignal, onCleanup, useContext, type Accessor } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useNavigation } from "../../app/navigation";
import { useToasts } from "../../app/toasts";
import { useDaemon } from "../../daemon/context";
import type { CreateTerminalBody } from "../../daemon/endpoints";
import type { TerminalSummary } from "../../daemon/generated/protocol";
import { upsertTerminal } from "../../daemon/state";

export type SpawnTerminalRequest = Partial<CreateTerminalBody>;

/** The terminal drawer (wide) or full-screen terminal (narrow), and which terminal it shows. */
export interface TerminalDrawerController {
  isOpen: Accessor<boolean>;
  /** The chosen terminal while it exists, otherwise the first one. */
  activeId: Accessor<string | null>;
  active: Accessor<TerminalSummary | null>;
  terminals: Accessor<TerminalSummary[]>;
  /** Opens the drawer, on `id` when given. */
  show(id?: string | null): void;
  hide(): void;
  toggle(): void;
  select(id: string): void;
  /**
   * Starts a shell and shows it. Without a `cwd` it opens in the selected session's folder and
   * belongs to that session. Errors become a toast and resolve to null.
   */
  spawn(request?: SpawnTerminalRequest): Promise<TerminalSummary | null>;
  kill(id: string): Promise<void>;
}

export function createTerminalDrawerController(): TerminalDrawerController {
  const daemon = useDaemon();
  const toasts = useToasts();
  const nav = useNavigation();
  const [open, setOpen] = createSignal(false);
  const [chosen, setChosen] = createSignal<string | null>(null);
  // Writes commit on the next flush; toggle() must see a show() from the same tick.
  let openNow = false;

  const terminals = () => daemon.state.terminals;
  const active = createMemo(() => {
    const list = terminals();
    const id = chosen();
    return list.find((t) => t.id === id) ?? list[0] ?? null;
  });

  const setOpenNow = (value: boolean) => {
    openNow = value;
    setOpen(value);
  };

  onCleanup(
    daemon.onEvent((ev) => {
      if (ev.type === "terminal_removed" && chosen() === ev.terminal_id) setChosen(null);
    }),
  );

  const selectedSession = () => {
    const sel = nav.selection();
    return sel?.kind === "session" ? (daemon.state.sessions.find((s) => s.id === sel.id) ?? null) : null;
  };

  const controller: TerminalDrawerController = {
    isOpen: open,
    activeId: () => active()?.id ?? null,
    active,
    terminals,
    show(id) {
      if (id) setChosen(id);
      setOpenNow(true);
    },
    hide: () => setOpenNow(false),
    toggle: () => setOpenNow(!openNow),
    select: (id) => void setChosen(id),
    async spawn(request = {}) {
      const session = request.cwd ? null : selectedSession();
      try {
        const term = await daemon.api.createTerminal({
          ...request,
          cwd: request.cwd ?? session?.cwd ?? "~",
          session_id: request.session_id ?? session?.id,
        });
        daemon.update((d) => upsertTerminal(d, term));
        controller.show(term.id);
        return term;
      } catch (err) {
        toasts.error(err instanceof Error ? err.message : String(err));
        return null;
      }
    },
    async kill(id) {
      try {
        await daemon.api.killTerminal(id);
      } catch (err) {
        toasts.error(err instanceof Error ? err.message : String(err));
      }
    },
  };
  return controller;
}

export const TerminalDrawerContext = createContext<TerminalDrawerController>();

/** Goes inside `SentinelProviders`, above the shell, so header actions and the drawer share it. */
export function TerminalDrawerProvider(props: { children?: JSX.Element }) {
  const controller = createTerminalDrawerController();
  return <TerminalDrawerContext value={controller}>{props.children}</TerminalDrawerContext>;
}

export function useTerminalDrawer(): TerminalDrawerController {
  return useContext(TerminalDrawerContext);
}
