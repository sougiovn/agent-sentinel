import { createContext, createSignal, useContext } from "solid-js";

/**
 * Lets a pushed full-screen layer (e.g. a chat on a phone) hide the shell's header and bottom
 * tabs while it is shown, like a navigation stack does on iOS.
 */
export interface ShellChrome {
  immersive: () => boolean;
  /** Returns the release function; the chrome comes back once every holder released it. */
  hold(): () => void;
}

export function createShellChrome(): ShellChrome {
  const [holders, setHolders] = createSignal(0);
  return {
    immersive: () => holders() > 0,
    hold() {
      setHolders((n) => n + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        setHolders((n) => Math.max(0, n - 1));
      };
    },
  };
}

export const ShellChromeContext = createContext<ShellChrome | null>(null);

export function useShellChrome(): ShellChrome | null {
  return useContext(ShellChromeContext);
}
