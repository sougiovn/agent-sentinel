import { lazy } from "solid-js";
import { Deferred } from "../../components/Deferred";
import type { FeatureSlots } from "../context";

// wterm and libghostty are the heaviest dependencies; load them when a terminal is first shown.
const TerminalView = lazy(() => import("./TerminalView"), { export: "TerminalView" });

/** Drop-in for `FeatureSlots.renderTerminal`. */
export const renderTerminalSlot: FeatureSlots["renderTerminal"] = (p) => (
  <Deferred>
    <TerminalView terminalId={p.terminalId} hostId={p.hostId} />
  </Deferred>
);
