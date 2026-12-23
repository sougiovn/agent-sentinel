import { SWIPE_HORIZONTAL_RATIO, SWIPE_LOCK_THRESHOLD_PX, type SwipeAxisDecision } from "./swipe";

/** Width of the revealed Edit + Remove action strip behind a queued bubble on mobile. */
export const QUEUED_SWIPE_REVEAL_PX = 120;
/** Minimum horizontal travel to trigger immediate full-swipe removal (in px). */
export const QUEUED_SWIPE_FULL_MIN_PX = 188;
/** Fraction of the row width that counts as a full-swipe removal. */
export const QUEUED_SWIPE_FULL_RATIO = 0.56;
/** Leftward flick velocity (px/ms) that snaps actions open past a short drag. */
export const QUEUED_SWIPE_FLICK_VELOCITY = 0.35;
/** Fast leftward flick velocity + minimum travel that triggers immediate removal. */
export const QUEUED_SWIPE_FULL_FLICK_VELOCITY = 0.85;
export const QUEUED_SWIPE_FULL_FLICK_MIN_PX = 140;

export type QueuedSwipeOutcome = "closed" | "open" | "remove";

export function queuedSwipeFullThreshold(rowWidth: number): number {
  return Math.max(QUEUED_SWIPE_FULL_MIN_PX, Math.round(rowWidth * QUEUED_SWIPE_FULL_RATIO));
}

/**
 * Decides whether a touch drag on a queued prompt row locks horizontally or yields to vertical scroll.
 * When closed, only leftward swipes (`dx < 0`) lock; when open, either direction locks so the user
 * can swipe right to close or keep swiping left to full-remove.
 */
export function decideQueuedSwipeAxis(dx: number, dy: number, isOpen: boolean): SwipeAxisDecision {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absX < SWIPE_LOCK_THRESHOLD_PX && absY < SWIPE_LOCK_THRESHOLD_PX) return "pending";
  if (!isOpen && dx >= 0) return "vertical";
  if (absX >= SWIPE_LOCK_THRESHOLD_PX && absX > absY * SWIPE_HORIZONTAL_RATIO) return "horizontal";
  return "vertical";
}

/** Clamps the leftward reveal offset (positive px = shifted left) with gentle rubber-band past max. */
export function clampQueuedSwipeOffset(rawOffset: number, rowWidth: number): number {
  if (rawOffset <= 0) return 0;
  const max = Math.max(queuedSwipeFullThreshold(rowWidth) + 48, QUEUED_SWIPE_REVEAL_PX + 64);
  if (rawOffset <= max) return rawOffset;
  return max + (rawOffset - max) * 0.25;
}

/** Clamps a reveal-only row swipe (positive px = shifted left), rubber-banding past the actions width. */
export function clampRevealSwipeOffset(rawOffset: number, revealWidth: number): number {
  if (rawOffset <= 0) return 0;
  if (rawOffset <= revealWidth) return rawOffset;
  return revealWidth + (rawOffset - revealWidth) * 0.2;
}

/** Resolves whether a reveal-only row swipe snaps open or closed (it never removes on full swipe). */
export function resolveRevealSwipeOutcome(params: {
  offsetX: number;
  revealWidth: number;
  /** Positive = moving left (opening); negative = moving right (closing). */
  velocityLeftPxPerMs: number;
  wasOpen: boolean;
  cancelled?: boolean;
}): "closed" | "open" {
  const { offsetX, revealWidth, velocityLeftPxPerMs, wasOpen, cancelled } = params;
  if (cancelled) return wasOpen ? "open" : "closed";
  if (wasOpen) {
    if (offsetX <= revealWidth * 0.65 || velocityLeftPxPerMs <= -QUEUED_SWIPE_FLICK_VELOCITY) {
      return "closed";
    }
    return "open";
  }
  if (offsetX >= revealWidth * 0.45 || (offsetX >= 28 && velocityLeftPxPerMs >= QUEUED_SWIPE_FLICK_VELOCITY)) {
    return "open";
  }
  return "closed";
}

/** Resolves whether releasing a swipe closes, snaps open (Edit + Remove), or immediately removes. */
export function resolveQueuedSwipeOutcome(params: {
  offsetX: number;
  rowWidth: number;
  /** Positive = moving left (opening/removing); negative = moving right (closing). */
  velocityLeftPxPerMs: number;
  wasOpen: boolean;
  cancelled?: boolean;
}): QueuedSwipeOutcome {
  const { offsetX, rowWidth, velocityLeftPxPerMs, wasOpen, cancelled } = params;
  if (cancelled) return wasOpen ? "open" : "closed";
  const fullThreshold = queuedSwipeFullThreshold(rowWidth);
  if (
    offsetX >= fullThreshold ||
    (offsetX >= QUEUED_SWIPE_FULL_FLICK_MIN_PX && velocityLeftPxPerMs >= QUEUED_SWIPE_FULL_FLICK_VELOCITY)
  ) {
    return "remove";
  }
  if (wasOpen) {
    // Already open: swiping back right past a small threshold or flicking right closes it.
    if (offsetX <= QUEUED_SWIPE_REVEAL_PX * 0.65 || velocityLeftPxPerMs <= -QUEUED_SWIPE_FLICK_VELOCITY) {
      return "closed";
    }
    return "open";
  }
  if (offsetX >= QUEUED_SWIPE_REVEAL_PX * 0.45 || (offsetX >= 28 && velocityLeftPxPerMs >= QUEUED_SWIPE_FLICK_VELOCITY)) {
    return "open";
  }
  return "closed";
}
