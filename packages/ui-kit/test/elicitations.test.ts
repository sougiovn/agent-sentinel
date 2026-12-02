import { describe, expect, test } from "vitest";
import {
  elicitationAnswers,
  elicitationHeadline,
  elicitationSteps,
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
