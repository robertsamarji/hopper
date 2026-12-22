import { describe, expect, it } from "bun:test";

import {
  resolvePromptText,
  substituteIssueNumberTemplate,
} from "./template.ts";

describe("substituteIssueNumberTemplate", () => {
  it("replaces every exact {{issue.number}} occurrence with the integer issue number", () => {
    const result = substituteIssueNumberTemplate(
      "Implement issue #{{issue.number}} and close #{{issue.number}}.",
      44
    );

    expect(result).toBe("Implement issue #44 and close #44.");
  });

  it("leaves all other {{...}} sequences untouched, including whitespace variants and untrusted issue fields", () => {
    const input = [
      "Target: #{{issue.number}}",
      "Spaced: {{ issue.number }}",
      "Title: {{issue.title}}",
      "Body: {{issue.body}}",
      "Comments: {{issue.comments}}",
      "Go/Docker: {{.Names}} {{json .}}",
      "Mustache: {{other.var}}",
    ].join("\n");

    const result = substituteIssueNumberTemplate(input, 123);

    expect(result).toBe(
      [
        "Target: #123",
        "Spaced: {{ issue.number }}",
        "Title: {{issue.title}}",
        "Body: {{issue.body}}",
        "Comments: {{issue.comments}}",
        "Go/Docker: {{.Names}} {{json .}}",
        "Mustache: {{other.var}}",
      ].join("\n")
    );
  });

  it("throws a RangeError for non-positive or non-integer issue numbers", () => {
    expect(() =>
      substituteIssueNumberTemplate("Issue #{{issue.number}}", 0)
    ).toThrow(RangeError);
    expect(() =>
      substituteIssueNumberTemplate("Issue #{{issue.number}}", -5)
    ).toThrow(RangeError);
    expect(() =>
      substituteIssueNumberTemplate("Issue #{{issue.number}}", 1.5)
    ).toThrow(RangeError);
    expect(() =>
      substituteIssueNumberTemplate("Issue #{{issue.number}}", Number.NaN)
    ).toThrow(RangeError);
  });
});

describe("resolvePromptText", () => {
  it("substitutes {{issue.number}} in inline prompt text", () => {
    const resolved = resolvePromptText(
      { source: "inline", text: "Fix #{{issue.number}} ({{issue.title}})" },
      new Map(),
      44
    );

    expect(resolved).toBe("Fix #44 ({{issue.title}})");
  });

  it("substitutes {{issue.number}} in preloaded prompt file snapshot content", () => {
    const snapshot = new Map<string, string>([
      [
        ".hopper/prompts/implement.md",
        "Read issue #{{issue.number}} and preserve {{.GoTemplate}}.",
      ],
    ]);

    const resolved = resolvePromptText(
      { source: "file", path: ".hopper/prompts/implement.md" },
      snapshot,
      99
    );

    expect(resolved).toBe("Read issue #99 and preserve {{.GoTemplate}}.");
  });

  it("throws a descriptive error when a prompt file is missing from the preloaded snapshot", () => {
    expect(() =>
      resolvePromptText(
        { source: "file", path: ".hopper/prompts/missing.md" },
        new Map(),
        44
      )
    ).toThrow('Prompt file ".hopper/prompts/missing.md" was not found');
  });
});
