import type { JSX } from "@solidjs/web";
import { FeatureContext, createNewSessionController, type FeatureSlots } from "./context";
import { NewSessionOverlay } from "./new-session/NewSessionOverlay";

/**
 * The shared features' context (slots, the new-session overlay). Goes inside `SentinelProviders`,
 * around the app's shell.
 */
export function SentinelFeatures(props: { slots: FeatureSlots; children?: JSX.Element }) {
  const newSession = createNewSessionController();
  return (
    <FeatureContext value={{ slots: props.slots, newSession }}>
      {props.children}
      <NewSessionOverlay />
    </FeatureContext>
  );
}
