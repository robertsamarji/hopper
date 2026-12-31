import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export type ReadmeGuardIssueKind = "placeholder-url" | "readme-missing";

export interface ReadmeGuardIssue {
  readonly kind: ReadmeGuardIssueKind;
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

const DOCS_BASE_URL_PLACEHOLDER = "<DOCS_BASE_URL>";

export const validateReadmeContent = (
  content: string,
  file = "README.md"
): ReadmeGuardIssue[] => {
  const issues: ReadmeGuardIssue[] = [];
  const lines = content.split(/\r?\n/u);

  for (const [index, line] of lines.entries()) {
    if (line.includes(DOCS_BASE_URL_PLACEHOLDER)) {
      issues.push({
        kind: "placeholder-url",
        file,
        line: index + 1,
        message: `Found forbidden "${DOCS_BASE_URL_PLACEHOLDER}" placeholder in ${file}; replace with the live production docs URL.`,
      });
    }
  }

  return issues;
};

export const validateReadmeFile = (readmePath: string): ReadmeGuardIssue[] => {
  const fileLabel = path.basename(readmePath);

  if (!existsSync(readmePath)) {
    return [
      {
        kind: "readme-missing",
        file: fileLabel,
        line: 1,
        message: `Expected ${fileLabel} at "${readmePath}" to exist.`,
      },
    ];
  }

  return validateReadmeContent(readFileSync(readmePath, "utf-8"), fileLabel);
};
