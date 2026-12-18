import { describe, expect, test } from "vitest";
import { splitCommandMentions } from "../src/lib/command-mentions";

const names = ["grilling", "feature-sliced-design", "review", "review-pr", "$pdf"];

describe("splitCommandMentions", () => {
  test("formats known commands at the start, after whitespace and after punctuation", () => {
    expect(splitCommandMentions("Test /grilling and /feature-sliced-design.", names)).toEqual([
      { text: "Test ", command: false },
      { text: "/grilling", command: true },
      { text: " and ", command: false },
      { text: "/feature-sliced-design", command: true },
      { text: ".", command: false },
    ]);
    expect(splitCommandMentions("(/review)", names)).toEqual([
      { text: "(", command: false },
      { text: "/review", command: true },
      { text: ")", command: false },
    ]);
  });

  test("leaves unknown slashes and paths alone", () => {
    expect(splitCommandMentions("see /usr/bin and /tmp", names)).toEqual([
      { text: "see /usr/bin and /tmp", command: false },
    ]);
    expect(splitCommandMentions("path/review", names)).toEqual([
      { text: "path/review", command: false },
    ]);
  });

  test("uses the longest matching command name", () => {
    expect(splitCommandMentions("/review-pr", ["review", "review-pr"])).toEqual([
      { text: "/review-pr", command: true },
    ]);
  });

  test("formats provider-prefixed names", () => {
    expect(splitCommandMentions("use /$pdf", names)).toEqual([
      { text: "use ", command: false },
      { text: "/$pdf", command: true },
    ]);
  });

  test("returns the text unchanged without known names", () => {
    expect(splitCommandMentions("Test /grilling", [])).toEqual([
      { text: "Test /grilling", command: false },
    ]);
  });
});
