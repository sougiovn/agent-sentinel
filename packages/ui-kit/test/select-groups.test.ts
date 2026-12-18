import { describe, expect, test } from "vitest";
import { groupSelectOptions, type GroupedOption } from "../src/lib/select-groups";

describe("groupSelectOptions", () => {
  test("groups by explicit ACP group preserving group and option order", () => {
    const options: GroupedOption[] = [
      { value: "gemini-neon", name: "Gemini Neon", group: "Google" },
      { value: "claude-opus", name: "Claude Opus", group: "Anthropic" },
      { value: "gemini-carbon", name: "Gemini Carbon", group: "Google" },
      { value: "gpt-5", name: "GPT-5", group: "OpenAI" },
      { value: "custom", name: "Custom" },
    ];
    const result = groupSelectOptions(options);
    expect(result.grouped).toBe(true);
    expect(result.groups.map((g) => [g.label, g.options.map((o) => o.value)])).toEqual([
      ["Google", ["gemini-neon", "gemini-carbon"]],
      ["Anthropic", ["claude-opus"]],
      ["OpenAI", ["gpt-5"]],
      ["Other", ["custom"]],
    ]);
  });

  test("falls back to grouping slash-prefixed provider/model IDs when enabled and multiple providers exist", () => {
    const options: GroupedOption[] = [
      { value: "opencode/big-pickle", name: "opencode/big-pickle" },
      { value: "opencode-go/deepseek-v4.1-flash", name: "opencode-go/deepseek-v4.1-flash" },
      { value: "opencode/gpt-5-nano", name: "opencode/gpt-5-nano" },
      { value: "opencode-go/minimax-m2.5", name: "opencode-go/minimax-m2.5" },
    ];
    const result = groupSelectOptions(options, { inferProviderFromSlash: true });
    expect(result.grouped).toBe(true);
    expect(result.groups.map((g) => [g.label, g.options.map((o) => o.value)])).toEqual([
      ["opencode", ["opencode/big-pickle", "opencode/gpt-5-nano"]],
      ["opencode-go", ["opencode-go/deepseek-v4.1-flash", "opencode-go/minimax-m2.5"]],
    ]);
  });

  test("stays ungrouped when only one provider prefix exists or inference is off", () => {
    const singleProvider: GroupedOption[] = [
      { value: "opencode/big-pickle", name: "Big Pickle" },
      { value: "opencode/gpt-5-nano", name: "GPT-5 Nano" },
    ];
    expect(groupSelectOptions(singleProvider, { inferProviderFromSlash: true }).grouped).toBe(false);

    const multiProvider: GroupedOption[] = [
      { value: "opencode/big-pickle", name: "Big Pickle" },
      { value: "opencode-go/minimax-m2.5", name: "MiniMax M2.5" },
    ];
    expect(groupSelectOptions(multiProvider).grouped).toBe(false);
  });

  test("stays ungrouped when options have no group and no provider prefix", () => {
    const flat: GroupedOption[] = [
      { value: "opus", name: "Opus" },
      { value: "sonnet", name: "Sonnet" },
    ];
    const result = groupSelectOptions(flat, { inferProviderFromSlash: true });
    expect(result.grouped).toBe(false);
    expect(result.groups).toEqual([{ label: null, options: flat }]);
  });
});
