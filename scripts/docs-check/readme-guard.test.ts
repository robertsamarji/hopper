import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveDefaultDocsCheckPaths, runAllDocsChecks } from "./index.ts";
import { validateReadmeContent, validateReadmeFile } from "./readme-guard.ts";

describe("README post-cutover docs URL guard", () => {
  test("passes when README uses live production docs URLs with no placeholder", () => {
    const content = [
      "# Hopper",
      "",
      "Read the [Quick Start](https://hopper-two-weld.vercel.app/docs/quick-start).",
    ].join("\n");

    expect(validateReadmeContent(content, "README.md")).toEqual([]);
  });

  test("rejects any <DOCS_BASE_URL> placeholder with line number", () => {
    const content = [
      "# Hopper",
      "",
      "Read the [Quick Start](<DOCS_BASE_URL>/docs/quick-start).",
      "And the [Reference](<DOCS_BASE_URL>/docs/reference/cli/overview).",
    ].join("\n");

    const issues = validateReadmeContent(content, "README.md");

    expect(issues).toHaveLength(2);
    expect(issues[0]).toMatchObject({
      kind: "placeholder-url",
      file: "README.md",
      line: 3,
    });
    expect(issues[1]).toMatchObject({
      kind: "placeholder-url",
      file: "README.md",
      line: 4,
    });
  });

  test("reads README.md from disk and flags missing files or placeholders", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "hopper-readme-guard-"));

    try {
      const readmePath = path.join(tempDir, "README.md");
      const missingIssues = validateReadmeFile(readmePath);

      expect(missingIssues).toHaveLength(1);
      expect(missingIssues[0]).toMatchObject({
        kind: "readme-missing",
        file: "README.md",
        line: 1,
      });

      writeFileSync(
        readmePath,
        "# Hopper\n\nSee <DOCS_BASE_URL>/docs/quick-start\n",
        "utf-8"
      );

      const placeholderIssues = validateReadmeFile(readmePath);

      expect(placeholderIssues).toHaveLength(1);
      expect(placeholderIssues[0]).toMatchObject({
        kind: "placeholder-url",
        file: "README.md",
        line: 3,
      });

      writeFileSync(
        readmePath,
        "# Hopper\n\nSee https://hopper-two-weld.vercel.app/docs/quick-start\n",
        "utf-8"
      );

      expect(validateReadmeFile(readmePath)).toEqual([]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("wires the README placeholder guard into runAllDocsChecks", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "hopper-docs-check-"));

    try {
      const tempReadme = path.join(tempDir, "README.md");
      writeFileSync(
        tempReadme,
        "# Hopper\n\n[Quick Start](<DOCS_BASE_URL>/docs/quick-start)\n",
        "utf-8"
      );

      const defaultPaths = resolveDefaultDocsCheckPaths();

      expect(defaultPaths.readmePath).toBe(
        path.join(defaultPaths.repoRoot, "README.md")
      );

      const summaries = await runAllDocsChecks({
        ...defaultPaths,
        readmePath: tempReadme,
      });

      const readmeSummary = summaries.find(
        (summary) => summary.name === "README Live Docs URL"
      );

      expect(readmeSummary).toBeDefined();
      expect(readmeSummary?.messages).toHaveLength(1);
      expect(readmeSummary?.messages[0]).toContain("<DOCS_BASE_URL>");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
