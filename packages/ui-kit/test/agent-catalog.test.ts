import { describe, expect, test } from "vitest";
import { catalogFor, choicesWithCurrent, effortChoices, findChoice } from "../src/lib/agent-catalog";
import { agentCatalog } from "./fixtures";

const CLAUDE = agentCatalog("claude", { sonnet: ["low", "high"], haiku: [] });

describe("agent catalogs", () => {
  test("an agent the daemon hasn't described gets an empty catalog", () => {
    const c = catalogFor([CLAUDE], "codex");
    expect(c.models).toEqual([]);
    expect(c.source).toBe("none");
    expect(catalogFor([CLAUDE], "claude")).toBe(CLAUDE);
  });

  test("choices match by value or name, any case", () => {
    expect(findChoice(CLAUDE.models, "SONNET")?.value).toBe("sonnet");
    expect(findChoice(CLAUDE.models, " ")).toBeNull();
    expect(findChoice(CLAUDE.models, "gpt")).toBeNull();
  });

  test("efforts follow the model, and the default model's when none is picked", () => {
    expect(effortChoices(CLAUDE, "haiku")).toEqual([]);
    expect(effortChoices(CLAUDE, "").map((c) => c.value)).toEqual(["low", "high"]);
    expect(effortChoices(CLAUDE, "unknown").map((c) => c.value)).toEqual(["low", "high"]);
  });

  test("a stored value the agent no longer offers stays listed", () => {
    expect(choicesWithCurrent(CLAUDE.models, "sonnet", false)).toBe(CLAUDE.models);
    expect(choicesWithCurrent(CLAUDE.models, "", true)).toBe(CLAUDE.models);
    expect(choicesWithCurrent(CLAUDE.models, "opus-3", false).at(-1)).toEqual({
      value: "opus-3",
      name: "opus-3 (not offered now)",
    });
  });
});
