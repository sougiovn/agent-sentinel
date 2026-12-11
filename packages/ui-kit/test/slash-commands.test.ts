import { describe, expect, test } from "vitest";
import type { AgentCommandInfo } from "../src/daemon/generated/protocol";
import { applySlashCommand, filterSlashCommands, findSlashCommandToken } from "../src/lib/slash-commands";

const commands: AgentCommandInfo[] = [
  { name: "review", description: "Review changes", input_hint: "branch or PR" },
  { name: "grill-me", description: "Interview me about the plan" },
  { name: "github:review-pr", description: "Review a pull request" },
  { name: "goal", description: "Keep working until the objective is met" },
];

describe("findSlashCommandToken", () => {
  test("finds a leading slash and tracks the query", () => {
    expect(findSlashCommandToken("/", 1)).toEqual({ start: 0, end: 1, query: "" });
    expect(findSlashCommandToken("/rev", 4)).toEqual({ start: 0, end: 4, query: "rev" });
  });

  test("finds a token after existing text", () => {
    expect(findSlashCommandToken("hello /", 7)).toEqual({ start: 6, end: 7, query: "" });
    expect(findSlashCommandToken("hello /rev", 10)).toEqual({ start: 6, end: 10, query: "rev" });
    expect(findSlashCommandToken(" /", 2)).toEqual({ start: 1, end: 2, query: "" });
  });

  test("closes after the command name or when the slash is inside a path", () => {
    expect(findSlashCommandToken("/review ", 8)).toBeNull();
    expect(findSlashCommandToken("/review branch", 14)).toBeNull();
    expect(findSlashCommandToken("path/to", 4)).toBeNull();
    expect(findSlashCommandToken("see /usr/bin", 12)).toBeNull();
  });

  test("stays open while editing inside the command name", () => {
    expect(findSlashCommandToken("/review", 4)).toEqual({ start: 0, end: 7, query: "review" });
    expect(findSlashCommandToken("/review ", 7)).toEqual({ start: 0, end: 7, query: "review" });
  });

  test("handles carets past either end of the text", () => {
    expect(findSlashCommandToken("/rev", 99)).toEqual({ start: 0, end: 4, query: "rev" });
    expect(findSlashCommandToken("/rev", -1)).toBeNull();
  });
});

describe("filterSlashCommands", () => {
  test("shows every command when the query is empty", () => {
    expect(filterSlashCommands(commands, "")).toEqual(commands);
  });

  test("ranks name prefixes before substrings and descriptions", () => {
    expect(filterSlashCommands(commands, "re").map((c) => c.name)).toEqual([
      "review",
      "github:review-pr",
    ]);
    expect(filterSlashCommands(commands, "interview").map((c) => c.name)).toEqual(["grill-me"]);
  });

  test("keeps agent order for equally ranked matches", () => {
    expect(filterSlashCommands(commands, "eview").map((c) => c.name)).toEqual([
      "review",
      "github:review-pr",
    ]);
  });

  test("returns nothing when no name or description matches", () => {
    expect(filterSlashCommands(commands, "nope")).toEqual([]);
  });
});

describe("applySlashCommand", () => {
  test("replaces the token and leaves room for arguments", () => {
    const token = findSlashCommandToken("/rev", 4)!;
    expect(applySlashCommand("/rev", token, "review")).toEqual({
      text: "/review ",
      cursorPos: 8,
    });
  });

  test("keeps the caret before existing text and avoids a double space", () => {
    const token = findSlashCommandToken("/rev more", 4)!;
    expect(applySlashCommand("/rev more", token, "review")).toEqual({
      text: "/review more",
      cursorPos: 8,
    });
  });

  test("moves a mid-message command to the start and keeps the draft as input", () => {
    const token = findSlashCommandToken("explain this /rev", 17)!;
    expect(applySlashCommand("explain this /rev", token, "review")).toEqual({
      text: "/review explain this ",
      cursorPos: 21,
    });
  });

  test("inserts a skill at the caret instead of moving it", () => {
    const token = findSlashCommandToken("explain this /rev", 17)!;
    expect(applySlashCommand("explain this /rev", token, "review", true)).toEqual({
      text: "explain this /review ",
      cursorPos: 21,
    });
  });

  test("keeps a skill between surrounding text", () => {
    const token = findSlashCommandToken("explain /rev the bug", 11)!;
    expect(applySlashCommand("explain /rev the bug", token, "review", true)).toEqual({
      text: "explain /review the bug",
      cursorPos: 16,
    });
  });

  test("normalizes the join when text follows the mid-message command", () => {
    const token = findSlashCommandToken("explain /rev the bug", 11)!;
    expect(applySlashCommand("explain /rev the bug", token, "review")).toEqual({
      text: "/review explain the bug",
      cursorPos: 23,
    });
  });
});
