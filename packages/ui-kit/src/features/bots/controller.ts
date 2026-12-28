import { createContext, createSignal, useContext, type Accessor } from "solid-js";
import { LOCAL_HOST_ID, normalizeHostId } from "../../daemon/hosts";
import { useFeatures } from "../context";

export interface BotsManagerController {
  isOpen: Accessor<boolean>;
  hostId: Accessor<string>;
  open(hostId?: string): void;
  close(): void;
  setOpen(open: boolean): void;
  setHostId(hostId: string): void;
}

/**
 * `LeashFeatures` creates one and hands it to both `slots.rooms.openBotsManager` and the
 * `<BotsManagerProvider>`, so they share one open state.
 */
export function createBotsManagerController(): BotsManagerController {
  const [isOpen, setIsOpen] = createSignal(false);
  const [hostId, setHostIdSignal] = createSignal<string>(LOCAL_HOST_ID);
  return {
    isOpen,
    hostId,
    open: (targetHostId?: string) => {
      if (targetHostId !== undefined) setHostIdSignal(normalizeHostId(targetHostId));
      setIsOpen(true);
    },
    close: () => void setIsOpen(false),
    setOpen: (open) => void setIsOpen(open),
    setHostId: (id) => void setHostIdSignal(normalizeHostId(id)),
  };
}

export const BotsManagerContext = createContext<BotsManagerController | null>(null);

/** Opens the bots manager: the provider's, else the app's rooms slot; a no-op without either. */
export function useOpenBotsManager(): (hostId?: string) => void {
  const controller = useContext(BotsManagerContext);
  if (controller) return controller.open;
  let slots: ReturnType<typeof useFeatures>["slots"] | undefined;
  try {
    slots = useFeatures().slots;
  } catch {
    // Solid 2 throws for a context without a provider; standalone use has no slots.
  }
  return (hostId?: string) => slots?.rooms?.openBotsManager(hostId);
}
