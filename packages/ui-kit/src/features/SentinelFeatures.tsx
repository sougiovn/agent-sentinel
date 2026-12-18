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
import { TerminalDrawerProvider, useTerminalDrawer } from "./terminal/controller";
import { renderTerminalSlot } from "./terminal/TerminalDrawer";

/** The real diff viewer, terminal and rooms; a created terminal is shown in the terminal drawer. */
function useDefaultSlots(bots: BotsManagerController): FeatureSlots {
  const daemon = useDaemon();
  const drawer = useTerminalDrawer();
  return {
    renderDiff: renderDiffSlot,
    renderTerminal: renderTerminalSlot,
    rooms: roomsSlot({ openBotsManager: bots.open }),
    onTerminalCreated(terminal) {
      daemon.update((d) => upsertTerminal(d, terminal));
      drawer.show(terminal.id);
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
 * The shared features' context: slots, the new-session overlay, the terminal drawer and the bots
 * manager. Goes inside `SentinelProviders`, around the app's shell. `slots` replaces the defaults
 * wholesale (tests use it to render stand-ins and to leave rooms out).
 */
export function SentinelFeatures(props: { slots?: FeatureSlots; children?: JSX.Element }) {
  const bots = createBotsManagerController();
  return (
    <TerminalDrawerProvider>
      <BotsManagerProvider controller={bots}>
        <FeatureRoot slots={props.slots} bots={bots}>
          {props.children}
        </FeatureRoot>
      </BotsManagerProvider>
    </TerminalDrawerProvider>
  );
}
