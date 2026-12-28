import { createMemo, createSignal, type Accessor } from "solid-js";
import { useToasts } from "../../app/toasts";
import { useDaemon } from "../../daemon/context";
import type { SessionSummary } from "../../daemon/generated/protocol";
import { upsertSession } from "../../daemon/state";
import { modeOption, nextMode } from "../../lib/agent-modes";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Changing a session's ACP config options: the agent's permission mode, model, thinking level. */
export function useSessionControls(
  session: Accessor<SessionSummary>,
  hostId?: Accessor<string | null | undefined>,
) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const [configBusyId, setConfigBusyId] = createSignal<string | null>(null);
  const mode = createMemo(() => modeOption(session().config_options));

  function setMode(value: string) {
    const opt = mode();
    if (!opt || opt.current_value === value || session().status === "exited") return;
    void selectConfig(opt.id, value);
  }

  async function selectConfig(configId: string, value: string): Promise<boolean> {
    if (configBusyId()) return false;
    setConfigBusyId(configId);
    const hid = hostId?.() ?? undefined;
    try {
      const updated = await daemon.apiFor(hid).setSessionConfigOption(session().id, { config_id: configId, value });
      daemon.update((d) => upsertSession(d, updated), hid);
      return true;
    } catch (err) {
      toasts.error(message(err));
      return false;
    } finally {
      setConfigBusyId(null);
    }
  }

  return {
    /** The agent's permission-mode option; null when the agent has no modes. */
    mode,
    modeBusy: () => configBusyId() !== null && configBusyId() === mode()?.id,
    setMode,
    /** Moves to the next mode, as Shift+Tab does in Claude Code (never into bypassPermissions). */
    cycleMode() {
      const opt = mode();
      const next = opt ? nextMode(opt.options, opt.current_value) : null;
      if (next) setMode(next);
    },
    configBusyId,
    selectConfig,
  };
}

export type SessionControls = ReturnType<typeof useSessionControls>;
