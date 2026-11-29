import { describe, expect, test } from "bun:test";
import {
  decideBidirectionalSwipeAxis,
  decideSwipeAxis,
  resolveSwipeTabIndex,
  shouldCompleteSwipeBack,
} from "../src/lib/swipe";

describe("swipe-back gesture logic", () => {
  test("stays pending inside the initial deadzone", () => {
    expect(decideSwipeAxis(0, 0)).toBe("pending");
    expect(decideSwipeAxis(6, 3)).toBe("pending");
    expect(decideSwipeAxis(-5, 4)).toBe("pending");
  });

  test("locks horizontal for clear rightward swipes", () => {
    expect(decideSwipeAxis(18, 2)).toBe("horizontal");
    expect(decideSwipeAxis(24, -10)).toBe("horizontal");
  });

  test("locks vertical for vertical scrolls or leftward swipes", () => {
    expect(decideSwipeAxis(4, 20)).toBe("vertical");
    expect(decideSwipeAxis(15, 16)).toBe("vertical");
    expect(decideSwipeAxis(-20, 0)).toBe("vertical");
  });

  test("completes swipe-back on sufficient distance or quick flick", () => {
    expect(
      shouldCompleteSwipeBack({ offsetX: 120, viewportWidth: 390, velocityPxPerMs: 0.1 }),
    ).toBe(true);
    expect(
      shouldCompleteSwipeBack({ offsetX: 48, viewportWidth: 390, velocityPxPerMs: 0.6 }),
    ).toBe(true);
  });

  test("cancels swipe-back on short slow drag or cancelled touch", () => {
    expect(
      shouldCompleteSwipeBack({ offsetX: 30, viewportWidth: 390, velocityPxPerMs: 0.1 }),
    ).toBe(false);
    expect(
      shouldCompleteSwipeBack({
        offsetX: 200,
        viewportWidth: 390,
        velocityPxPerMs: 0.9,
        cancelled: true,
      }),
    ).toBe(false);
  });
});

describe("bidirectional tab swipe gesture logic", () => {
  test("locks horizontal for both leftward and rightward drags", () => {
    expect(decideBidirectionalSwipeAxis(0, 0)).toBe("pending");
    expect(decideBidirectionalSwipeAxis(-18, 4)).toBe("horizontal");
    expect(decideBidirectionalSwipeAxis(18, -4)).toBe("horizontal");
    expect(decideBidirectionalSwipeAxis(-8, 16)).toBe("vertical");
    expect(decideBidirectionalSwipeAxis(14, 14)).toBe("vertical");
  });

  test("advances or retreats tab index on distance or flick", () => {
    // Chat (0) -> Diff (1) via leftward drag
    expect(
      resolveSwipeTabIndex({
        currentIndex: 0,
        tabCount: 3,
        offsetX: -110,
        viewportWidth: 390,
        velocityPxPerMs: -0.1,
      }),
    ).toBe(1);
    // Diff (1) -> Term (2) via quick left flick
    expect(
      resolveSwipeTabIndex({
        currentIndex: 1,
        tabCount: 3,
        offsetX: -40,
        viewportWidth: 390,
        velocityPxPerMs: -0.5,
      }),
    ).toBe(2);
    // Term (2) -> Diff (1) via rightward drag
    expect(
      resolveSwipeTabIndex({
        currentIndex: 2,
        tabCount: 3,
        offsetX: 105,
        viewportWidth: 390,
        velocityPxPerMs: 0.1,
      }),
    ).toBe(1);
    // Diff (1) -> Chat (0) via quick right flick
    expect(
      resolveSwipeTabIndex({
        currentIndex: 1,
        tabCount: 3,
        offsetX: 38,
        viewportWidth: 390,
        velocityPxPerMs: 0.45,
      }),
    ).toBe(0);
  });

  test("clamps at boundaries and ignores short or cancelled drags", () => {
    expect(
      resolveSwipeTabIndex({
        currentIndex: 0,
        tabCount: 3,
        offsetX: 150,
        viewportWidth: 390,
        velocityPxPerMs: 0.8,
      }),
    ).toBe(0);
    expect(
      resolveSwipeTabIndex({
        currentIndex: 2,
        tabCount: 3,
        offsetX: -150,
        viewportWidth: 390,
        velocityPxPerMs: -0.8,
      }),
    ).toBe(2);
    expect(
      resolveSwipeTabIndex({
        currentIndex: 1,
        tabCount: 3,
        offsetX: -24,
        viewportWidth: 390,
        velocityPxPerMs: -0.1,
      }),
    ).toBe(1);
    expect(
      resolveSwipeTabIndex({
        currentIndex: 1,
        tabCount: 3,
        offsetX: -180,
        viewportWidth: 390,
        velocityPxPerMs: -0.9,
        cancelled: true,
      }),
    ).toBe(1);
  });
});
