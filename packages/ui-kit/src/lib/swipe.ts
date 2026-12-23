export const SWIPE_EDGE_ZONE_PX = 36;
export const SWIPE_LOCK_THRESHOLD_PX = 10;
export const SWIPE_HORIZONTAL_RATIO = 1.35;
export const SWIPE_COMPLETE_RATIO = 0.28;
export const SWIPE_COMPLETE_MIN_PX = 110;
export const SWIPE_FLICK_MIN_PX = 36;
export const SWIPE_FLICK_VELOCITY_PX_MS = 0.42;

export const TAB_SWIPE_COMPLETE_RATIO = 0.24;
export const TAB_SWIPE_COMPLETE_MIN_PX = 96;
export const TAB_SWIPE_FLICK_MIN_PX = 32;
export const TAB_SWIPE_FLICK_VELOCITY_PX_MS = 0.35;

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

export function decideRightDrawerOpenAxis(dx: number, dy: number): SwipeAxisDecision {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);

  if (absX < SWIPE_LOCK_THRESHOLD_PX && absY < SWIPE_LOCK_THRESHOLD_PX) {
    return "pending";
  }

  // Only right-to-left swipes (dx < 0) pull the right-side drawer open
  if (dx >= 0) {
    return "vertical";
  }

  if (-dx >= SWIPE_LOCK_THRESHOLD_PX && -dx > absY * SWIPE_HORIZONTAL_RATIO) {
    return "horizontal";
  }

  return "vertical";
}

export function decideBidirectionalSwipeAxis(dx: number, dy: number): SwipeAxisDecision {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);

  if (absX < SWIPE_LOCK_THRESHOLD_PX && absY < SWIPE_LOCK_THRESHOLD_PX) {
    return "pending";
  }

  if (absX >= SWIPE_LOCK_THRESHOLD_PX && absX > absY * SWIPE_HORIZONTAL_RATIO) {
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

export function shouldCompleteDrawerSwipe(params: {
  offsetX: number;
  drawerWidth: number;
  velocityPxPerMs: number;
  cancelled?: boolean;
}): boolean {
  if (params.cancelled) return false;
  const threshold = Math.min(
    SWIPE_COMPLETE_MIN_PX,
    Math.max(64, params.drawerWidth * SWIPE_COMPLETE_RATIO),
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

export function shouldCompleteSwipeDown(params: {
  offsetY: number;
  viewportHeight: number;
  velocityPxPerMs: number;
  cancelled?: boolean;
}): boolean {
  if (params.cancelled || params.offsetY <= 0) return false;
  const threshold = Math.min(
    SWIPE_COMPLETE_MIN_PX,
    Math.max(64, params.viewportHeight * SWIPE_COMPLETE_RATIO),
  );
  if (params.offsetY >= threshold) return true;
  return (
    params.offsetY >= SWIPE_FLICK_MIN_PX &&
    params.velocityPxPerMs >= SWIPE_FLICK_VELOCITY_PX_MS
  );
}

export function resolveSwipeTabIndex(params: {
  currentIndex: number;
  tabCount: number;
  offsetX: number;
  viewportWidth: number;
  velocityPxPerMs: number;
  cancelled?: boolean;
}): number {
  const { currentIndex, tabCount, offsetX, viewportWidth, velocityPxPerMs, cancelled } = params;
  if (cancelled || tabCount <= 1 || offsetX === 0) return currentIndex;

  const threshold = Math.min(
    TAB_SWIPE_COMPLETE_MIN_PX,
    Math.max(56, viewportWidth * TAB_SWIPE_COMPLETE_RATIO),
  );

  // Swiping left (negative offset) advances to next tab
  if (offsetX < 0 && currentIndex < tabCount - 1) {
    const dist = -offsetX;
    if (
      dist >= threshold ||
      (dist >= TAB_SWIPE_FLICK_MIN_PX && velocityPxPerMs <= -TAB_SWIPE_FLICK_VELOCITY_PX_MS)
    ) {
      return currentIndex + 1;
    }
  }

  // Swiping right (positive offset) goes back to previous tab
  if (offsetX > 0 && currentIndex > 0) {
    if (
      offsetX >= threshold ||
      (offsetX >= TAB_SWIPE_FLICK_MIN_PX && velocityPxPerMs >= TAB_SWIPE_FLICK_VELOCITY_PX_MS)
    ) {
      return currentIndex - 1;
    }
  }

  return currentIndex;
}
