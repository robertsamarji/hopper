import { describe, expect, it } from "bun:test";

import {
  encodeAskQuestionWireResponse,
  isAskQuestionElicitation,
  parseAskQuestionSchema,
} from "./ask-question.ts";
import type { ParsedAskQuestion } from "./ask-question.ts";

describe("parseAskQuestionSchema", () => {
  it("parses single-select, multi-select, and q{i}_other fields in numeric index order", () => {
    const requestedSchema = {
      type: "object",
      properties: {
        q2: {
          type: "array",
          title: "Pick toppings",
          items: {
            anyOf: [
              { const: "1", title: "Cheese" },
              { const: "2", title: "Mushrooms" },
              { const: "3", title: "Olives" },
            ],
          },
        },
        q2_other: {
          type: "string",
          title: "Other",
          description: "Optional free-form answer to: Pick toppings",
        },
        q1: {
          type: "string",
          title: "Pick a size",
          oneOf: [
            { const: "1", title: "Small" },
            { const: "2", title: "Large" },
          ],
        },
        q1_other: {
          type: "string",
          title: "Other",
          description: "Optional free-form answer to: Pick a size",
        },
        q10: {
          type: "string",
          title: "Confirm deployment?",
          oneOf: [
            { const: "1", title: "Yes" },
            { const: "2", title: "No" },
          ],
        },
      },
    };

    const parsed = parseAskQuestionSchema(requestedSchema);

    expect(parsed).toEqual([
      {
        index: 1,
        key: "q1",
        otherKey: "q1_other",
        prompt: "Pick a size",
        selectionMode: "single",
        options: [
          { constValue: "1", title: "Small" },
          { constValue: "2", title: "Large" },
        ],
      },
      {
        index: 2,
        key: "q2",
        otherKey: "q2_other",
        prompt: "Pick toppings",
        selectionMode: "multi",
        options: [
          { constValue: "1", title: "Cheese" },
          { constValue: "2", title: "Mushrooms" },
          { constValue: "3", title: "Olives" },
        ],
      },
      {
        index: 10,
        key: "q10",
        otherKey: null,
        prompt: "Confirm deployment?",
        selectionMode: "single",
        options: [
          { constValue: "1", title: "Yes" },
          { constValue: "2", title: "No" },
        ],
      },
    ]);
  });

  it("ignores non-ask_question schemas and invalid property definitions", () => {
    expect(parseAskQuestionSchema(null)).toEqual([]);
    expect(parseAskQuestionSchema("not-an-object")).toEqual([]);
    expect(
      parseAskQuestionSchema({
        type: "object",
        properties: {
          apiKey: { type: "string", title: "API Key" },
          region: { type: "string", enum: ["us-east-1", "eu-west-1"] },
        },
      })
    ).toEqual([]);
    // q1 without oneOf or items.anyOf is not a valid ask_question schema
    expect(
      parseAskQuestionSchema({
        type: "object",
        properties: {
          q1: { type: "string", title: "Free text only" },
          q2: { type: "array", title: "Empty array" },
        },
      })
    ).toEqual([]);
    // q1_other with non-string type is not treated as otherKey
    expect(
      parseAskQuestionSchema({
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Pick one",
            oneOf: [{ const: "1", title: "A" }],
          },
          q1_other: { type: "number" },
        },
      })
    ).toEqual([
      {
        index: 1,
        key: "q1",
        otherKey: null,
        prompt: "Pick one",
        selectionMode: "single",
        options: [{ constValue: "1", title: "A" }],
      },
    ]);
  });
});

describe("isAskQuestionElicitation", () => {
  const sampleQuestion: ParsedAskQuestion = {
    index: 1,
    key: "q1",
    otherKey: "q1_other",
    prompt: "Pick one",
    selectionMode: "single",
    options: [{ constValue: "1", title: "Alpha" }],
  };

  it("accepts form elicitations correlated with ask_question or uncorrelated with valid q1..qN schema", () => {
    expect(
      isAskQuestionElicitation({
        mode: "form",
        toolCallName: "ask_question",
        questions: [sampleQuestion],
      })
    ).toBe(true);

    expect(
      isAskQuestionElicitation({
        mode: "form",
        questions: [sampleQuestion],
      })
    ).toBe(true);
  });

  it("rejects non-form modes, non-ask_question MCP tools, and empty parsed questions", () => {
    expect(
      isAskQuestionElicitation({
        mode: "url",
        toolCallName: "ask_question",
        questions: [sampleQuestion],
      })
    ).toBe(false);

    expect(
      isAskQuestionElicitation({
        mode: "form",
        toolCallName: "mcp__github__create_token",
        questions: [sampleQuestion],
      })
    ).toBe(false);

    expect(
      isAskQuestionElicitation({
        mode: "form",
        toolCallName: "ask_question",
        questions: [],
      })
    ).toBe(false);
  });
});

describe("encodeAskQuestionWireResponse", () => {
  const q1: ParsedAskQuestion = {
    index: 1,
    key: "q1",
    otherKey: "q1_other",
    prompt: "Pick a size",
    selectionMode: "single",
    options: [
      { constValue: "1", title: "Small" },
      { constValue: "2", title: "Large" },
    ],
  };

  const q2: ParsedAskQuestion = {
    index: 2,
    key: "q2",
    otherKey: "q2_other",
    prompt: "Pick toppings",
    selectionMode: "multi",
    options: [
      { constValue: "1", title: "Cheese" },
      { constValue: "2", title: "Mushrooms" },
    ],
  };

  it("encodes single-select, multi-select, and q{i}_other write-in answers", () => {
    const response = encodeAskQuestionWireResponse([
      {
        status: "answered",
        question: q1,
        selectedConstValues: ["2"],
        otherText: null,
      },
      {
        status: "answered",
        question: q2,
        selectedConstValues: ["1", "2"],
        otherText: "Extra jalapeños",
      },
    ]);

    expect(response).toEqual({
      action: "accept",
      content: {
        q1: "2",
        q2: ["1", "2"],
        q2_other: "Extra jalapeños",
      },
    });
  });

  it("encodes write-in-only answers without setting q{i} when no preset option was chosen", () => {
    const response = encodeAskQuestionWireResponse([
      {
        status: "answered",
        question: q1,
        selectedConstValues: [],
        otherText: "Custom XL",
      },
    ]);

    expect(response).toEqual({
      action: "accept",
      content: {
        q1_other: "Custom XL",
      },
    });
  });

  it("omits only skipped q{i} and q{i}_other keys on partial-batch skip", () => {
    const response = encodeAskQuestionWireResponse([
      {
        status: "answered",
        question: q1,
        selectedConstValues: ["1"],
        otherText: null,
      },
      {
        status: "skipped",
        question: q2,
      },
    ]);

    expect(response).toEqual({
      action: "accept",
      content: {
        q1: "1",
      },
    });

    if (response.action === "accept") {
      expect("q2" in response.content).toBe(false);
      expect("q2_other" in response.content).toBe(false);
    }
  });

  it("encodes whole-batch skip as { action: 'decline' }", () => {
    expect(
      encodeAskQuestionWireResponse([
        { status: "skipped", question: q1 },
        { status: "skipped", question: q2 },
      ])
    ).toEqual({ action: "decline" });

    expect(encodeAskQuestionWireResponse([])).toEqual({ action: "decline" });
  });
});
