import { createContext, createSignal, useContext, type Accessor } from "solid-js";
import { useFeatures } from "../context";

export interface BotsManagerController {
  isOpen: Accessor<boolean>;
  open(): void;
  close(): void;
  setOpen(open: boolean): void;
}

/**
 * `SentinelFeatures` creates one and hands it to both `slots.rooms.openBotsManager` and the
 * `<BotsManagerProvider>`, so they share one open state.
 */
export function createBotsManagerController(): BotsManagerController {
  const [isOpen, setIsOpen] = createSignal(false);
  return {
    isOpen,
    open: () => void setIsOpen(true),
    close: () => void setIsOpen(false),
    setOpen: (open) => void setIsOpen(open),
  };
}

export const BotsManagerContext = createContext<BotsManagerController | null>(null);

/** Opens the bots manager: the provider's, else the app's rooms slot; a no-op without either. */
export function useOpenBotsManager(): () => void {
  const controller = useContext(BotsManagerContext);
  if (controller) return controller.open;
  let slots: ReturnType<typeof useFeatures>["slots"] | undefined;
  try {
    slots = useFeatures().slots;
  } catch {
    // Solid 2 throws for a context without a provider; standalone use has no slots.
  }
  return () => slots?.rooms?.openBotsManager();
}
