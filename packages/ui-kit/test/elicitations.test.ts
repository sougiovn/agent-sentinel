import { describe, expect, test } from "vitest";
import {
  elicitationAnswers,
  elicitationHeadline,
  elicitationOptions,
  elicitationSecret,
  elicitationSteps,
  formatCountdown,
} from "../src/lib/elicitations";

const schema = {
  type: "object",
  properties: {
    q0: {
      type: "string",
      title: "Environment",
      description: "Which environment should I deploy to?",
      oneOf: [
        { const: "Staging", title: "Staging" },
        { const: "Production", title: "Production" },
      ],
    },
    q0_custom: { type: "string", title: "Environment (other)" },
    q1: {
      type: "array",
      title: "Checks",
      items: { anyOf: [{ const: "Tests", title: "Tests" }, { const: "Lint", title: "Lint" }] },
    },
    q1_custom: { type: "string", title: "Checks (other)" },
    q2: { type: "string", title: "Release name" },
  },
  required: [],
};

describe("elicitation parsing", () => {
  test("groups qN and qN_custom into one step each", () => {
    const steps = elicitationSteps(schema);
    expect(steps.map((s) => s.key)).toEqual(["q0", "q1", "q2"]);
    expect(steps[0]!.customKey).toBe("q0_custom");
    expect(steps[1]!.customKey).toBe("q1_custom");
    expect(steps[2]!.customKey).toBeUndefined();
  });

  test("maps answers back to question titles and option labels", () => {
    const answers = elicitationAnswers({
      requested_schema: schema,
      resolved_content: { q0: "Production", q1: ["Tests", "Lint"], q2: "Brrrr" },
    });
    expect(answers).toEqual([
      { question: "Environment", description: "Which environment should I deploy to?", answer: "Production" },
      { question: "Checks", description: undefined, answer: "Tests, Lint" },
      { question: "Release name", description: undefined, answer: "Brrrr" },
    ]);
    expect(elicitationHeadline({ requested_schema: schema })).toBe("Environment +2");
  });

  test("prefers a custom answer and shows unanswered questions as a dash", () => {
    const answers = elicitationAnswers({
      requested_schema: schema,
      resolved_content: { q0_custom: "Local", q1: ["Tests"], q1_custom: "Security scan" },
    });
    expect(answers[0]!.answer).toBe("Local");
    expect(answers[1]!.answer).toBe("Tests, Security scan");
    expect(answers[2]!.answer).toBe("—");
  });

  test("handles booleans and numbers", () => {
    const answers = elicitationAnswers({
      requested_schema: {
        type: "object",
        properties: {
          confirm: { type: "boolean", title: "Confirm" },
          count: { type: "integer", title: "Count" },
        },
      },
      resolved_content: { confirm: false, count: 0 },
    });
    expect(answers.map((a) => a.answer)).toEqual(["No", "0"]);
  });
});

// As agy 1.5.20 renders the ask_question tool.
const agySchema = {
  type: "object",
  properties: {
    q1: {
      type: "string",
      title: "Which color do you prefer?",
      oneOf: [
        { const: "1", title: "Red" },
        { const: "2", title: "Blue" },
      ],
    },
    q1_other: {
      type: "string",
      title: "Other",
      description: "Optional free-form answer to: Which color do you prefer?",
    },
  },
};

describe("Antigravity questions", () => {
  test("groups qN and qN_other into one step", () => {
    const steps = elicitationSteps(agySchema);
    expect(steps.map((s) => [s.key, s.customKey])).toEqual([["q1", "q1_other"]]);
    expect(steps[0]!.otherValue).toBeUndefined();
    expect(elicitationOptions(steps[0]!).map((o) => [o.value, o.label])).toEqual([
      ["1", "Red"],
      ["2", "Blue"],
    ]);
    expect(elicitationHeadline({ requested_schema: agySchema })).toBe("Which color do you prefer?");
  });

  test("shows a selected option and a typed Other answer", () => {
    expect(
      elicitationAnswers({
        requested_schema: agySchema,
        resolved_content: { q1: "1" },
      })[0]!.answer,
    ).toBe("Red");
    expect(
      elicitationAnswers({
        requested_schema: agySchema,
        resolved_content: { q1_other: "Green" },
      })[0]!.answer,
    ).toBe("Green");
  });
});

// As claude-agent-acp renders AskUserQuestion.
const claudeSchema = {
  type: "object",
  properties: {
    question_0: {
      type: "string",
      title: "Database",
      description: "Which database should the service use?",
      oneOf: [
        { const: "Postgres", title: "Postgres", description: "Relational" },
        { const: "SQLite", title: "SQLite", description: "SQLite", _meta:{ "_claude/askUserQuestionOption": { preview: "…" } } },
      ],
    },
    question_0_custom: { type: "string", title: "Other" },
    question_1: {
      type: "array",
      title: "Extras",
      description: "Which extras should I add?",
      items: { anyOf: [{ const: "Cache", title: "Cache" }, { const: "Metrics", title: "Metrics" }] },
    },
    question_1_custom: { type: "string", title: "Other" },
  },
};

// As codex-acp renders request_user_input.
const codexSchema = {
  type: "object",
  properties: {
    env: {
      title: "Which environment should I deploy to?",
      description: "Environment",
      type: "string",
      oneOf: [
        { const: "Staging", title: "Staging" },
        { const: "Production", title: "Production" },
        { const: "None of the above", title: "None of the above", description: "Provide a different answer in the note field." },
      ],
      _meta: { codex: { isOther: true, isSecret: false } },
    },
    env_note: {
      type: "string",
      title: "Additional answer or note",
      _meta: { codex: { questionId: "env", role: "user_note", isSecret: false } },
    },
    token: {
      title: "Paste the deploy token",
      type: "string",
      _meta: { codex: { isOther: false, isSecret: true } },
    },
  },
  required: ["env", "token"],
};

describe("Claude and Codex questions", () => {
  test("groups Claude's question_N_custom fields", () => {
    const steps = elicitationSteps(claudeSchema);
    expect(steps.map((s) => [s.key, s.customKey])).toEqual([
      ["question_0", "question_0_custom"],
      ["question_1", "question_1_custom"],
    ]);
    expect(steps[0]!.otherValue).toBeUndefined();
    expect(elicitationOptions(steps[0]!).map((o) => [o.value, o.description])).toEqual([
      ["Postgres", "Relational"],
      ["SQLite", undefined],
    ]);
  });

  test("groups Codex's note field and hides its None of the above option", () => {
    const steps = elicitationSteps(codexSchema);
    expect(steps.map((s) => [s.key, s.customKey])).toEqual([
      ["env", "env_note"],
      ["token", undefined],
    ]);
    expect(steps[0]!.otherValue).toBe("None of the above");
    expect(elicitationOptions(steps[0]!).map((o) => o.value)).toEqual(["Staging", "Production"]);
    expect(elicitationSecret(steps[0]!)).toBe(false);
    expect(elicitationSecret(steps[1]!)).toBe(true);
  });

  test("follows Codex's questionId when the note key had to be renamed", () => {
    const steps = elicitationSteps({
      type: "object",
      properties: {
        a: { type: "string", oneOf: [{ const: "x" }, { const: "None of the above" }] },
        a_note: { type: "string", title: "A real question" },
        a_note1: { type: "string", _meta: { codex: { questionId: "a", role: "user_note" } } },
      },
    });
    expect(steps.map((s) => [s.key, s.customKey])).toEqual([
      ["a", "a_note1"],
      ["a_note", undefined],
    ]);
  });

  test("shows Codex's typed answer in the Q&A and never a secret", () => {
    const answers = elicitationAnswers({
      requested_schema: codexSchema,
      resolved_content: { env: "None of the above", env_note: "Local", token: "s3cret" },
    });
    expect(answers.map((a) => [a.question, a.answer])).toEqual([
      ["Which environment should I deploy to?", "Local"],
      ["Paste the deploy token", "••••••"],
    ]);
  });

  test("formats the countdown", () => {
    expect(formatCountdown(42_000)).toBe("0:42");
    expect(formatCountdown(41_001)).toBe("0:42");
    expect(formatCountdown(125_000)).toBe("2:05");
    expect(formatCountdown(3_725_000)).toBe("1:02:05");
    expect(formatCountdown(-5)).toBe("0:00");
  });
});
