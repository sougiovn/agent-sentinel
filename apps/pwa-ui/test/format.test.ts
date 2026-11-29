import { describe, expect, test } from "bun:test";
import {
  contextUsagePercent,
  formatCost,
  formatTokenCount,
  sessionStatusLabel,
  sessionStatusVariant,
} from "../src/lib/format";

describe("usage formatting helpers", () => {
  test("formats token counts compactly", () => {
    expect(formatTokenCount(null)).toBe("—");
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(842)).toBe("842");
    expect(formatTokenCount(12_400)).toBe("12.4k");
    expect(formatTokenCount(200_000)).toBe("200k");
    expect(formatTokenCount(1_250_000)).toBe("1.25M");
    expect(formatTokenCount(12_400_000)).toBe("12.4M");
  });

  test("formats costs with currency", () => {
    expect(formatCost(null)).toBe("—");
    expect(formatCost(0.0042, "USD")).toBe("$0.0042");
    expect(formatCost(0.042, "USD")).toBe("$0.042");
    expect(formatCost(1.5, "USD")).toBe("$1.50");
    expect(formatCost(0.25, "EUR")).toBe("0.250 EUR");
  });

  test("computes clamped context usage percentage", () => {
    expect(contextUsagePercent(null)).toBeNull();
    expect(contextUsagePercent({ context_used: 1000, context_size: 0 })).toBeNull();
    expect(contextUsagePercent({ context_used: 50_000, context_size: 200_000 })).toBe(25);
    expect(contextUsagePercent({ context_used: 250_000, context_size: 200_000 })).toBe(100);
  });

  test("maps session statuses to badge variants and labels", () => {
    expect(sessionStatusVariant("running")).toBe("info");
    expect(sessionStatusVariant("starting")).toBe("info");
    expect(sessionStatusVariant("waiting_approval")).toBe("warning");
    expect(sessionStatusVariant("idle")).toBe("success");
    expect(sessionStatusVariant("error")).toBe("destructive");
    expect(sessionStatusVariant("exited")).toBe("secondary");

    expect(sessionStatusLabel("running")).toBe("running");
    expect(sessionStatusLabel("idle")).toBe("idle");
    expect(sessionStatusLabel("waiting_approval")).toBe("waiting approval");
    expect(sessionStatusLabel(null)).toBe("unknown");
  });
});
