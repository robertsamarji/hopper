import { z } from "zod";

const QUESTION_KEY_PATTERN = /^q(?<index>[1-9]\d*)$/u;

const JsonValueSchema = z.json();

export type AskQuestionJsonValue = z.infer<typeof JsonValueSchema>;

const AskQuestionOptionSchema = z.looseObject({
  const: z.string(),
  title: z.string(),
});

const SingleSelectPropertySchema = z.looseObject({
  type: z.literal("string"),
  title: z.string().optional(),
  oneOf: z.array(AskQuestionOptionSchema).min(1),
});

const MultiSelectPropertySchema = z.looseObject({
  type: z.literal("array"),
  title: z.string().optional(),
  items: z.looseObject({
    anyOf: z.array(AskQuestionOptionSchema).min(1),
  }),
});

const OtherPropertySchema = z.looseObject({
  type: z.literal("string"),
});

const RequestedSchemaObjectSchema = z.looseObject({
  type: z.literal("object").optional(),
  properties: z.record(z.string(), JsonValueSchema),
});

export interface AskQuestionOption {
  constValue: string;
  title: string;
}

export type AskQuestionSelectionMode = "single" | "multi";

export interface ParsedAskQuestion {
  index: number;
  key: string;
  otherKey: string | null;
  prompt: string;
  selectionMode: AskQuestionSelectionMode;
  options: AskQuestionOption[];
}

export interface IsAskQuestionElicitationInput {
  mode?: string;
  toolCallName?: string;
  questions: readonly ParsedAskQuestion[];
}

export type AskQuestionAnswerInput =
  | {
      status: "answered";
      question: ParsedAskQuestion;
      selectedConstValues: readonly string[];
      otherText: string | null;
    }
  | {
      status: "skipped";
      question: ParsedAskQuestion;
    };

export type AskQuestionWireResponse =
  | {
      action: "accept";
      content: Record<string, string | string[]>;
    }
  | {
      action: "decline";
    };

const resolveOtherKey = (
  properties: Record<string, AskQuestionJsonValue>,
  key: string
): string | null => {
  const candidateKey = `${key}_other`;

  if (!Object.hasOwn(properties, candidateKey)) {
    return null;
  }

  return OtherPropertySchema.safeParse(properties[candidateKey]).success
    ? candidateKey
    : null;
};

const buildParsedQuestion = (input: {
  index: number;
  key: string;
  otherKey: string | null;
  title: string | undefined;
  selectionMode: AskQuestionSelectionMode;
  rawOptions: readonly { const: string; title: string }[];
}): ParsedAskQuestion => ({
  index: input.index,
  key: input.key,
  otherKey: input.otherKey,
  prompt:
    input.title !== undefined && input.title.length > 0
      ? input.title
      : `Question ${input.index}`,
  selectionMode: input.selectionMode,
  options: input.rawOptions.map((option) => ({
    constValue: option.const,
    title: option.title,
  })),
});

export const parseAskQuestionSchema = (
  requestedSchema: AskQuestionJsonValue | undefined
): ParsedAskQuestion[] => {
  const parsedRoot = RequestedSchemaObjectSchema.safeParse(requestedSchema);

  if (!parsedRoot.success) {
    return [];
  }

  const { properties } = parsedRoot.data;
  const parsed: ParsedAskQuestion[] = [];

  for (const [key, propertyValue] of Object.entries(properties)) {
    const match = QUESTION_KEY_PATTERN.exec(key);

    if (match === null) {
      continue;
    }

    const index = Math.trunc(Number(match.groups?.index ?? "0"));
    const otherKey = resolveOtherKey(properties, key);
    const singleResult = SingleSelectPropertySchema.safeParse(propertyValue);

    if (singleResult.success) {
      parsed.push(
        buildParsedQuestion({
          index,
          key,
          otherKey,
          title: singleResult.data.title,
          selectionMode: "single",
          rawOptions: singleResult.data.oneOf,
        })
      );

      continue;
    }

    const multiResult = MultiSelectPropertySchema.safeParse(propertyValue);

    if (multiResult.success) {
      parsed.push(
        buildParsedQuestion({
          index,
          key,
          otherKey,
          title: multiResult.data.title,
          selectionMode: "multi",
          rawOptions: multiResult.data.items.anyOf,
        })
      );
    }
  }

  parsed.sort((left, right) => left.index - right.index);

  return parsed;
};

export const isAskQuestionElicitation = (
  input: IsAskQuestionElicitationInput
): boolean => {
  if (input.mode !== "form" || input.questions.length === 0) {
    return false;
  }

  return (
    input.toolCallName === "ask_question" || input.toolCallName === undefined
  );
};

export const encodeAskQuestionWireResponse = (
  answers: readonly AskQuestionAnswerInput[]
): AskQuestionWireResponse => {
  const content: Record<string, string | string[]> = {};
  let answeredCount = 0;

  for (const entry of answers) {
    if (entry.status === "skipped") {
      continue;
    }

    const { question, selectedConstValues, otherText } = entry;
    let entryWroteField = false;

    if (question.selectionMode === "single") {
      const [firstValue] = selectedConstValues;

      if (firstValue !== undefined && firstValue.length > 0) {
        content[question.key] = firstValue;
        entryWroteField = true;
      }
    } else if (selectedConstValues.length > 0) {
      content[question.key] = [...selectedConstValues];
      entryWroteField = true;
    }

    if (
      question.otherKey !== null &&
      otherText !== null &&
      otherText.length > 0
    ) {
      content[question.otherKey] = otherText;
      entryWroteField = true;
    }

    if (entryWroteField) {
      answeredCount += 1;
    }
  }

  if (answeredCount === 0) {
    return { action: "decline" };
  }

  return { action: "accept", content };
};
