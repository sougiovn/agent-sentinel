export const SWIPE_EDGE_ZONE_PX = 36;
export const SWIPE_LOCK_THRESHOLD_PX = 10;
export const SWIPE_HORIZONTAL_RATIO = 1.35;
export const SWIPE_COMPLETE_RATIO = 0.28;
export const SWIPE_COMPLETE_MIN_PX = 110;
export const SWIPE_FLICK_MIN_PX = 36;
export const SWIPE_FLICK_VELOCITY_PX_MS = 0.42;

export type SwipeAxisDecision = "pending" | "horizontal" | "vertical";

export function decideSwipeAxis(dx: number, dy: number): SwipeAxisDecision {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);

  if (absX < SWIPE_LOCK_THRESHOLD_PX && absY < SWIPE_LOCK_THRESHOLD_PX) {
    return "pending";
  }

  // Only rightward swipes (dx > 0) initiate back navigation
  if (dx <= 0) {
    return "vertical";
  }

  if (dx >= SWIPE_LOCK_THRESHOLD_PX && dx > absY * SWIPE_HORIZONTAL_RATIO) {
    return "horizontal";
  }

  return "vertical";
}

export function shouldCompleteSwipeBack(params: {
  offsetX: number;
  viewportWidth: number;
  velocityPxPerMs: number;
  cancelled?: boolean;
}): boolean {
  if (params.cancelled) return false;
  const threshold = Math.min(
    SWIPE_COMPLETE_MIN_PX,
    Math.max(64, params.viewportWidth * SWIPE_COMPLETE_RATIO),
  );
  if (params.offsetX >= threshold) return true;
  if (
    params.offsetX >= SWIPE_FLICK_MIN_PX &&
    params.velocityPxPerMs >= SWIPE_FLICK_VELOCITY_PX_MS
  ) {
    return true;
  }
  return false;
}
