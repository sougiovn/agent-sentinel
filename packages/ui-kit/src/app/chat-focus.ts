import { createSignal } from "solid-js";

/**
 * The session whose chat panel is actually visible, if any. Notifications that are already
 * visible in the strip (task completion) use it to decide whether a toast is still needed.
 */
const [visibleChatSession, setVisibleChatSession] = createSignal<string | null>(null);

export { setVisibleChatSession, visibleChatSession };
