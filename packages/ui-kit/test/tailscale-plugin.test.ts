import { describe, expect, test } from "vitest";
import type { LeashConfig } from "../src/daemon/generated/protocol";
import {
  groupOfField,
  validateConfig,
  validateTailscaleHostname,
} from "../src/features/settings/fields";
import { encodeQrMatrix, qrSvgPath } from "../src/lib/qr";

function baseConfig(): LeashConfig {
  return {
    runtime: "embedded",
    multiplexer: "rex",
    pollIntervalSec: 60,
    evaluator: { agent: "claude", model: "sonnet", effort: "default", maxBudgetUsd: 0, failedLogLines: 150 },
    ignoredAuthors: ["@me"],
    failingConclusions: ["FAILURE"],
    defaultAgent: "claude",
    sessionPresets: [],
    agents: {
      claude: { command: "claude", args: [], acpCommand: null, model: "default", effort: "default" },
      codex: { command: "codex", args: [], acpCommand: null, model: "default", effort: "default" },
      agy: { command: "agy", args: [], acpCommand: null, model: "default", effort: "default" },
      opencode: { command: "opencode", args: [], acpCommand: null, model: "default", effort: "default" },
    },
    spawn: {
      layout: "leash-tab",
      maxPanesPerTab: 4,
      maxConcurrent: 0,
      busyTimeoutMin: 60,
      startTimeoutSec: 300,
      sessionName: "leash",
    },
    fixPromptTemplate: "fix",
    introPromptTemplate: "intro",
    newWatch: {
      onlyMine: true,
      repoRoots: ["~/work"],
      model: "default",
      effort: "default",
      agentMode: "default",
      startNow: true,
      includeExisting: true,
    },
    routines: {
      enabled: true,
      tickSec: 30,
      session: "new",
      overlap: "skip",
      model: "default",
      effort: "default",
      agentMode: "default",
      bunCommand: "bun",
      promptTemplate: "routine",
    },
    notifications: { enabled: true, method: "auto", events: {} },
    remotes: [],
    publicUrl: "",
    artifacts: {
      maxTextBytes: 10485760,
      maxImageBytes: 26214400,
      maxVideoBytes: 209715200,
      maxFileBytes: 52428800,
    },
    plugins: {
      tailscale: {
        enabled: false,
        hostname: "",
        allowedUsers: [],
      },
    },
  };
}

describe("Tailscale plugin config validation & QR pairing", () => {
  test("validates DNS label hostnames matching Rust config rules", () => {
    expect(validateTailscaleHostname("my-leash")).toBeNull();
    expect(validateTailscaleHostname("leash01")).toBeNull();
    expect(validateTailscaleHostname("")).not.toBeNull();
    expect(validateTailscaleHostname("-leading")).not.toBeNull();
    expect(validateTailscaleHostname("trailing-")).not.toBeNull();
    expect(validateTailscaleHostname("has.dot")).not.toBeNull();
    expect(validateTailscaleHostname("has_underscore")).not.toBeNull();
    expect(validateTailscaleHostname("a".repeat(64))).not.toBeNull();
  });

  test("requires hostname when plugins.tailscale.enabled is true and maps errors to device tab", () => {
    expect(groupOfField("plugins.tailscale.hostname")).toBe("device");
    expect(groupOfField("plugins.tailscale.allowedUsers")).toBe("device");

    const cfg = baseConfig();
    expect(validateConfig(cfg)).toBeNull();

    cfg.plugins.tailscale.enabled = true;
    expect(validateConfig(cfg)).toEqual({
      path: "plugins.tailscale.hostname",
      message: "plugins.tailscale.hostname is required when plugins.tailscale.enabled is true",
    });

    cfg.plugins.tailscale.hostname = "leash-vps";
    cfg.plugins.tailscale.allowedUsers = ["alice@github", "bob@example.com"];
    expect(validateConfig(cfg)).toBeNull();

    cfg.plugins.tailscale.allowedUsers = ["invalid user"];
    expect(validateConfig(cfg)?.path).toBe("plugins.tailscale.allowedUsers");
  });

  test("encodes Tailscale HTTPS URLs into valid QR matrices with finder patterns", () => {
    const matrix = encodeQrMatrix("https://leash-vps.tailfd4916.ts.net");
    expect(matrix).not.toBeNull();
    const n = matrix!.length;
    expect(n).toBeGreaterThanOrEqual(29);
    expect(matrix![0]!.length).toBe(n);

    // Top-left, top-right, and bottom-left 7x7 finder corners & centers are dark.
    for (const [top, left] of [
      [0, 0],
      [0, n - 7],
      [n - 7, 0],
    ] as const) {
      expect(matrix![top]![left]).toBe(true);
      expect(matrix![top + 6]![left + 6]).toBe(true);
      expect(matrix![top + 3]![left + 3]).toBe(true);
      expect(matrix![top + 1]![left + 1]).toBe(false);
    }

    const svg = qrSvgPath(matrix!, 2);
    expect(svg.viewBox).toBe(`0 0 ${n + 4} ${n + 4}`);
    expect(svg.d.startsWith("M")).toBe(true);

    expect(encodeQrMatrix("")).toBeNull();
    expect(encodeQrMatrix("x".repeat(200))).toBeNull();
  });
});
