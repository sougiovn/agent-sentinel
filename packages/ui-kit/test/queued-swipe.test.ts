import { describe, expect, test } from "vitest";
import {
  QUEUED_SWIPE_REVEAL_PX,
  clampQueuedSwipeOffset,
  clampRevealSwipeOffset,
  decideQueuedSwipeAxis,
  queuedSwipeFullThreshold,
  resolveQueuedSwipeOutcome,
  resolveRevealSwipeOutcome,
} from "../src/lib/queued-swipe";

describe("queued swipe math", () => {
  test("locks horizontally only on leftward swipes while closed, and bidirectionally while open", () => {
    expect(decideQueuedSwipeAxis(-4, 2, false)).toBe("pending");
    expect(decideQueuedSwipeAxis(-18, 4, false)).toBe("horizontal");
    expect(decideQueuedSwipeAxis(18, 2, false)).toBe("vertical");
    expect(decideQueuedSwipeAxis(18, 2, true)).toBe("horizontal");
    expect(decideQueuedSwipeAxis(-6, 18, false)).toBe("vertical");
  });

  test("snaps open past reveal threshold or on leftward flick", () => {
    expect(
      resolveQueuedSwipeOutcome({
        offsetX: QUEUED_SWIPE_REVEAL_PX * 0.6,
        rowWidth: 360,
        velocityLeftPxPerMs: 0.1,
        wasOpen: false,
      }),
    ).toBe("open");

    expect(
      resolveQueuedSwipeOutcome({
        offsetX: 34,
        rowWidth: 360,
        velocityLeftPxPerMs: 0.5,
        wasOpen: false,
      }),
    ).toBe("open");

    expect(
      resolveQueuedSwipeOutcome({
        offsetX: 20,
        rowWidth: 360,
        velocityLeftPxPerMs: 0.05,
        wasOpen: false,
      }),
    ).toBe("closed");
  });

  test("closes when swiping right from an open state", () => {
    expect(
      resolveQueuedSwipeOutcome({
        offsetX: 40,
        rowWidth: 360,
        velocityLeftPxPerMs: -0.2,
        wasOpen: true,
      }),
    ).toBe("closed");

    expect(
      resolveQueuedSwipeOutcome({
        offsetX: QUEUED_SWIPE_REVEAL_PX - 10,
        rowWidth: 360,
        velocityLeftPxPerMs: -0.5,
        wasOpen: true,
      }),
    ).toBe("closed");
  });

  test("triggers immediate removal on deep full-swipe or fast leftward flick", () => {
    const threshold = queuedSwipeFullThreshold(360);
    expect(
      resolveQueuedSwipeOutcome({
        offsetX: threshold,
        rowWidth: 360,
        velocityLeftPxPerMs: 0.1,
        wasOpen: false,
      }),
    ).toBe("remove");

    expect(
      resolveQueuedSwipeOutcome({
        offsetX: 150,
        rowWidth: 360,
        velocityLeftPxPerMs: 0.95,
        wasOpen: false,
      }),
    ).toBe("remove");
  });

  test("clamps negative offsets to 0 and applies rubber-band past max", () => {
    expect(clampQueuedSwipeOffset(-20, 360)).toBe(0);
    expect(clampQueuedSwipeOffset(80, 360)).toBe(80);
    const over = clampQueuedSwipeOffset(400, 360);
    expect(over).toBeLessThan(400);
    expect(over).toBeGreaterThan(queuedSwipeFullThreshold(360));
  });

  test("reveal-only swipes rubber-band past the actions width and never remove", () => {
    expect(clampRevealSwipeOffset(-12, 176)).toBe(0);
    expect(clampRevealSwipeOffset(90, 176)).toBe(90);
    const over = clampRevealSwipeOffset(300, 176);
    expect(over).toBeGreaterThan(176);
    expect(over).toBeLessThan(300);

    expect(
      resolveRevealSwipeOutcome({
        offsetX: 90,
        revealWidth: 176,
        velocityLeftPxPerMs: 0.05,
        wasOpen: false,
      }),
    ).toBe("open");
    expect(
      resolveRevealSwipeOutcome({
        offsetX: 30,
        revealWidth: 176,
        velocityLeftPxPerMs: 0.05,
        wasOpen: false,
      }),
    ).toBe("closed");
    expect(
      resolveRevealSwipeOutcome({
        offsetX: 170,
        revealWidth: 176,
        velocityLeftPxPerMs: 0.9,
        wasOpen: false,
      }),
    ).toBe("open");
    expect(
      resolveRevealSwipeOutcome({
        offsetX: 40,
        revealWidth: 176,
        velocityLeftPxPerMs: -0.2,
        wasOpen: true,
      }),
    ).toBe("closed");
  });
});
