import { useBreakpoint } from "../../hooks/useBreakpoint";
import type { FeatureSlots } from "../context";
import { RoomChat } from "./RoomChat";

export type RoomDetailProps = Parameters<NonNullable<FeatureSlots["rooms"]>["renderDetail"]>[0];

/** What `FeatureSlots.rooms.renderDetail` renders: the room chat, with a back button on narrow screens. */
export function RoomDetailPane(props: RoomDetailProps) {
  const bp = useBreakpoint();
  return (
    <RoomChat
      roomId={props.roomId}
      hostId={props.hostId}
      onBack={bp.isWide() ? undefined : props.onBack}
      onSegmentChange={(seg) => props.setSwipeBack(seg === "chat")}
      embedded={props.embedded}
      onHeaderActions={props.onHeaderActions}
      onDetachFromProject={props.onDetachFromProject}
      onOpenInSessions={props.onOpenInSessions}
    />
  );
}

/**
 * The `rooms` feature slot backed by ui-kit's room chat. `openBotsManager` is usually a
 * `createBotsManagerController().open` shared with `<BotsManagerProvider>`.
 */
export function roomsSlot(options: { openBotsManager: (hostId?: string) => void }): NonNullable<FeatureSlots["rooms"]> {
  return {
    renderDetail: (p) => <RoomDetailPane {...p} />,
    openBotsManager: options.openBotsManager,
  };
}
