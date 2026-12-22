import type { PromptSource } from "./hopper-config-schema.ts";

export const ISSUE_NUMBER_TEMPLATE_TOKEN = "{{issue.number}}";

export const assertPositiveIntegerIssueNumber = (issueNumber: number): void => {
  if (!Number.isInteger(issueNumber) || issueNumber < 1) {
    throw new RangeError(
      `Issue number must be a positive integer (>= 1); received ${String(issueNumber)}.`
    );
  }
};

export const substituteIssueNumberTemplate = (
  template: string,
  issueNumber: number
): string => {
  assertPositiveIntegerIssueNumber(issueNumber);

  return template.replaceAll(ISSUE_NUMBER_TEMPLATE_TOKEN, String(issueNumber));
};

export const resolvePromptText = (
  prompt: PromptSource,
  promptSnapshot: ReadonlyMap<string, string>,
  issueNumber: number
): string => {
  if (prompt.source === "inline") {
    return substituteIssueNumberTemplate(prompt.text, issueNumber);
  }

  const fileContent = promptSnapshot.get(prompt.path);

  if (fileContent === undefined) {
    throw new Error(
      `Prompt file ${JSON.stringify(prompt.path)} was not found in the preloaded prompt snapshot.`
    );
  }

  return substituteIssueNumberTemplate(fileContent, issueNumber);
};
