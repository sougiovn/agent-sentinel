import { createContext, useContext } from "solid-js";
import { WTerm } from "@wterm/dom";
import { GhosttyCore } from "@wterm/ghostty";

export interface TerminalEngineHandlers {
  /** Typed text. */
  onData(data: string): void;
  /** Raw bytes the emulator answers with (e.g. mouse reports). */
  onBinary(bytes: Uint8Array): void;
  onResize(cols: number, rows: number): void;
  onTitle(title: string): void;
}

/** The emulator a `<TerminalView>` draws into; wterm + libghostty unless a test swaps it. */
export interface TerminalEngine {
  readonly cols: number;
  readonly rows: number;
  write(data: Uint8Array | string): void;
  focus(): void;
  destroy(): void;
}

export type TerminalEngineFactory = (host: HTMLElement, handlers: TerminalEngineHandlers) => Promise<TerminalEngine>;

export const createGhosttyEngine: TerminalEngineFactory = async (host, handlers) => {
  const core = await GhosttyCore.load({ scrollbackLines: 5000 });
  const term = new WTerm(host, {
    core,
    autoResize: true,
    renderer: "dom",
    onData: handlers.onData,
    onBinary: handlers.onBinary,
    onResize: handlers.onResize,
    onTitle: (title) => {
      if (title) handlers.onTitle(title);
    },
  });
  try {
    await term.init();
  } catch (err) {
    term.destroy();
    throw err;
  }
  term.fit();
  return term;
};

/** `<TerminalEngineContext value={factory}>` swaps the emulator for everything below it. */
export const TerminalEngineContext = createContext<TerminalEngineFactory>(createGhosttyEngine);

export function useTerminalEngine(): TerminalEngineFactory {
  return useContext(TerminalEngineContext);
}
