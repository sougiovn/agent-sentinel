import { describe, expect, test } from "vitest";
import {
  abbreviateHome,
  agentShortName,
  contextUsagePercent,
  formatCost,
  formatTokenCount,
  formatUsd,
  sessionStatusLabel,
  sessionStatusVariant,
  statusDotClass,
} from "../../src/lib/format";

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

  // The desktop copy fell through to "secondary" for a starting session; the merged
  // helper follows the PWA and shows it as in-progress, matching statusDotClass.
  test("starting sessions badge as in progress", () => {
    expect(sessionStatusVariant("starting")).toBe("info");
    expect(sessionStatusVariant("exited")).toBe("secondary");
    expect(sessionStatusVariant(undefined)).toBe("secondary");
  });

  test("maps PR, ticket and routine statuses shared with sessions", () => {
    expect(sessionStatusVariant("needs_fix")).toBe("warning");
    expect(sessionStatusVariant("conflict")).toBe("warning");
    expect(sessionStatusVariant("merged")).toBe("success");
    expect(sessionStatusVariant("completed")).toBe("success");
    expect(sessionStatusVariant("failed")).toBe("destructive");
    expect(sessionStatusVariant("invalid")).toBe("destructive");
  });

  test("formats evaluator spend in USD", () => {
    expect(formatUsd(null)).toBe("$0.00");
    expect(formatUsd(0.0042)).toBe("$0.0042");
    expect(formatUsd(1.5)).toBe("$1.50");
  });

  test("short agent names are the agent kind", () => {
    expect(agentShortName("claude")).toBe("claude");
    expect(agentShortName("opencode")).toBe("opencode");
    expect(agentShortName("custom")).toBe("custom");
  });

  test("status dots use flat colors: blue running, amber waiting, gray idle, green unread", () => {
    expect(statusDotClass("running")).toBe("bg-status-active");
    expect(statusDotClass("starting")).toBe("bg-status-active");
    expect(statusDotClass("waiting_approval")).toBe("bg-status-waiting");
    expect(statusDotClass("idle")).toBe("bg-status-idle");
    expect(statusDotClass("idle", true)).toBe("bg-status-unread");
    expect(statusDotClass("error")).toBe("bg-status-error");
    expect(statusDotClass("exited")).toBe("bg-status-idle");
    for (const status of ["running", "starting", "waiting_approval", "idle", "error", "exited"] as const) {
      expect(statusDotClass(status)).not.toContain("animate-pulse");
    }
  });

  test("abbreviates paths under the host home directory", () => {
    expect(abbreviateHome("/home/dev/work/app", "/home/dev")).toBe("~/work/app");
    expect(abbreviateHome("/home/dev", "/home/dev/")).toBe("~");
    expect(abbreviateHome("/home/devil/app", "/home/dev")).toBe("/home/devil/app");
    expect(abbreviateHome("/work/alpha", "/home/dev")).toBe("/work/alpha");
    expect(abbreviateHome("/home/dev/app", "")).toBe("/home/dev/app");
  });
});
