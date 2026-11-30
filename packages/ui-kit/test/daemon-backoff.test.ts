import { describe, expect, test } from "vitest";
import { backoffDelay } from "../src/daemon/backoff";

describe("backoffDelay", () => {
  test("doubles from 1s and caps at 10s", () => {
    expect([0, 1, 2, 3, 4, 5, 20].map(backoffDelay)).toEqual([1000, 2000, 4000, 8000, 10_000, 10_000, 10_000]);
  });
});
