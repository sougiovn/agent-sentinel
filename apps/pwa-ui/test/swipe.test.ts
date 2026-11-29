import { describe, expect, test } from "bun:test";
import { decideSwipeAxis, shouldCompleteSwipeBack } from "../src/lib/swipe";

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
