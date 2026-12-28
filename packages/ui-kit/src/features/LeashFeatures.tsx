import type { JSX } from "@solidjs/web";
import { useDaemon } from "../daemon/context";
import { upsertTerminal } from "../daemon/state";
import { BotsManagerProvider } from "./bots/BotsManager";
import { createBotsManagerController, type BotsManagerController } from "./bots/controller";
import { FeatureContext, createNewSessionController, createSettingsController, type FeatureSlots } from "./context";
import { renderDiffSlot } from "./diff/slot";
import { NewSessionOverlay } from "./new-session/NewSessionOverlay";
import { roomsSlot } from "./rooms/RoomDetailPane";
import { SettingsOverlay } from "./settings/SettingsOverlay";
import { TerminalControllerProvider, useTerminalController } from "./terminal/controller";
import { renderTerminalSlot } from "./terminal/slot";

/** The real diff viewer, terminal and rooms; a created terminal opens in the Terminals view. */
function useDefaultSlots(bots: BotsManagerController): FeatureSlots {
  const daemon = useDaemon();
  const terminals = useTerminalController();
  return {
    renderDiff: renderDiffSlot,
    renderTerminal: renderTerminalSlot,
    rooms: roomsSlot({ openBotsManager: bots.open }),
    onTerminalCreated(terminal, hostId) {
      daemon.update((d) => upsertTerminal(d, terminal, "start"), hostId);
      terminals.open(terminal.id, hostId);
    },
  };
}

function FeatureRoot(props: { slots?: FeatureSlots; bots: BotsManagerController; children?: JSX.Element }) {
  const slots = props.slots ?? useDefaultSlots(props.bots);
  const newSession = createNewSessionController();
  const settings = createSettingsController();
  return (
    <FeatureContext value={{ slots, newSession, settings }}>
      {props.children}
      <NewSessionOverlay />
      <SettingsOverlay />
    </FeatureContext>
  );
}

/**
 * The shared features' context: slots, the new-session overlay, the terminals controller and the
 * bots manager. Goes inside `LeashProviders`, around the app's shell. `slots` replaces the
 * defaults wholesale (tests use it to render stand-ins and to leave rooms out).
 */
export function LeashFeatures(props: { slots?: FeatureSlots; children?: JSX.Element }) {
  const bots = createBotsManagerController();
  return (
    <TerminalControllerProvider>
      <BotsManagerProvider controller={bots}>
        <FeatureRoot slots={props.slots} bots={bots}>
          {props.children}
        </FeatureRoot>
      </BotsManagerProvider>
    </TerminalControllerProvider>
  );
}
