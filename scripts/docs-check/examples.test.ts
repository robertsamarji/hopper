import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildStarterConfig } from "../../packages/core/src/starter-config/builder.ts";
import {
  extractFencedCodeBlocks,
  validateExamplesInDirectory,
  validateMdxExamples,
  validateStarterConfigFixture,
} from "./examples.ts";

const VALID_HOPPER_CONFIG = JSON.stringify(
  {
    $schema:
      "https://raw.githubusercontent.com/robertsamarji/hopper/main/schemas/hopper.v1.schema.json",
    version: 1,
    defaultPipeline: "check",
    workspace: {
      mode: "in-place",
    },
    flow: {
      includeLabels: { mode: "all" },
      excludeLabels: { mode: "none" },
      skipParentIssues: true,
      skipBlockedIssues: true,
      skipIssuesWithOpenPr: true,
      excludeIssueTypes: { mode: "none" },
    },
    pipelines: {
      check: {
        conversation: "isolated",
        steps: [
          {
            name: "implement",
            type: "prompt",
            model: "<primary-model-slug>",
            permissions: "auto",
            timeoutSeconds: 300,
            prompt: {
              source: "file",
              path: ".hopper/prompts/implement.md",
            },
            addToContext: { mode: "none" },
          },
        ],
      },
    },
  },
  null,
  2
);

describe("Examples validator", () => {
  test("extracts fenced code blocks with line numbers and headers", () => {
    const mdx = [
      "# Title",
      "",
      '```json schema="StopActionSchema"',
      '{ "action": "stop", "outcome": "fail" }',
      "```",
      "",
      "```mermaid",
      "flowchart LR",
      "  A --> B",
      "```",
    ].join("\n");

    const blocks = extractFencedCodeBlocks(mdx);

    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.line).toBe(3);
    expect(blocks[0]?.header).toBe('json schema="StopActionSchema"');
    expect(blocks[1]?.line).toBe(7);
    expect(blocks[1]?.header).toBe("mermaid");
  });

  test("fails on unmarked fenced code blocks", () => {
    const mdx = [
      "```json",
      '{ "action": "continue" }',
      "```",
      "",
      "```bash",
      "hopper --version",
      "```",
      "",
      "```",
      "plain block",
      "```",
    ].join("\n");

    const issues = validateMdxExamples(mdx, "docs/sample.mdx");

    expect(issues).toHaveLength(3);
    expect(issues[0]?.message).toContain("meta tag");
    expect(issues[1]?.message).toContain("meta tag");
    expect(issues[2]?.message).toContain("meta tag");
  });

  test('validates json hopper-config and title="hopper.json" blocks including workspace-relative prompt.file containment', () => {
    const validMdx = [
      "```json hopper-config",
      VALID_HOPPER_CONFIG,
      "```",
      "",
      '```json title="hopper.json"',
      VALID_HOPPER_CONFIG,
      "```",
    ].join("\n");

    expect(validateMdxExamples(validMdx, "docs/valid.mdx")).toEqual([]);

    const escapingConfig = VALID_HOPPER_CONFIG.replace(
      ".hopper/prompts/implement.md",
      "../outside/prompt.md"
    );

    const invalidMdx = ["```json hopper-config", escapingConfig, "```"].join(
      "\n"
    );

    const issues = validateMdxExamples(invalidMdx, "docs/escaping.mdx");

    expect(issues.length).toBeGreaterThanOrEqual(1);
    expect(issues[0]?.message).toContain("hopper-config");
  });

  test('validates json schema="<ZodSchemaName>" blocks against exported Zod sub-schemas', () => {
    const validMdx = [
      '```json schema="ContinueActionSchema"',
      '{ "action": "continue" }',
      "```",
    ].join("\n");

    expect(validateMdxExamples(validMdx, "docs/schema-ok.mdx")).toEqual([]);

    const invalidMdx = [
      '```json schema="ContinueActionSchema"',
      '{ "action": "stop", "outcome": "fail" }',
      "```",
      "",
      '```json schema="DoesNotExistSchema"',
      "{}",
      "```",
    ].join("\n");

    const issues = validateMdxExamples(invalidMdx, "docs/schema-bad.mdx");

    expect(issues).toHaveLength(2);
    expect(issues[0]?.message).toContain("ContinueActionSchema");
    expect(issues[1]?.message).toContain("DoesNotExistSchema");
  });

  test("validates bash cli / sh cli blocks, pele Mermaid blocks, and allows output / not-checked blocks", () => {
    const validMdx = [
      "```bash cli",
      "hopper issue 42 --pipeline check",
      "```",
      "",
      "```sh cli",
      "curl -fsSL https://raw.githubusercontent.com/robertsamarji/hopper/main/install.sh | HOPPER_VERSION=v0.1.0 sh",
      "```",
      "",
      "```mermaid",
      "flowchart LR",
      "  A[Implement] --> B[Ship]",
      "```",
      "",
      "```text output",
      "Run succeeded",
      "```",
      "",
      "```xml not-checked",
      "<hopper-prompt>/review</hopper-prompt>",
      "```",
    ].join("\n");

    expect(validateMdxExamples(validMdx, "docs/all-ok.mdx")).toEqual([]);

    const invalidMdx = [
      "```bash cli",
      "hopper issue 42 --nonexistent-flag",
      "```",
      "",
      "```mermaid",
      "not-a-valid-diagram-type !!!",
      "```",
    ].join("\n");

    const issues = validateMdxExamples(invalidMdx, "docs/mixed-bad.mdx");

    expect(issues).toHaveLength(2);
    expect(issues[0]?.message).toContain("--nonexistent-flag");
    expect(issues[1]?.message).toContain("Mermaid");
  });

  test("equality-checks starter-config.json fixtures against buildStarterConfig()", () => {
    const built = buildStarterConfig({
      primaryModel: "<primary-model-slug>",
      summarizerModel: "<summarizer-model-slug>",
      scripts: {
        check: "bun run check",
        typecheck: "bun run typecheck",
        test: "bun run test",
      },
      workspaceSetup: {
        mode: "command",
        command: "bun install --frozen-lockfile",
        timeoutSeconds: 300,
      },
    });

    expect(
      validateStarterConfigFixture(built.configJson, "starter-config.json")
    ).toEqual([]);

    const drifted = built.configJson.replace(
      '"timeoutSeconds": 1200',
      '"timeoutSeconds": 999'
    );

    const issues = validateStarterConfigFixture(drifted, "starter-config.json");

    expect(issues.length).toBeGreaterThanOrEqual(1);
    expect(issues[0]?.message).toContain("buildStarterConfig");
  });

  test("validates MDX files, <include> directives, and examples directory JSON files together", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hopper-examples-test-"));

    try {
      const docsDir = path.join(tmpDir, "docs");
      const examplesDir = path.join(tmpDir, "examples");
      mkdirSync(docsDir, { recursive: true });
      mkdirSync(examplesDir, { recursive: true });

      writeFileSync(
        path.join(examplesDir, "sample.json"),
        VALID_HOPPER_CONFIG,
        "utf-8"
      );

      writeFileSync(
        path.join(docsDir, "page.mdx"),
        [
          "---",
          "title: Sample",
          "---",
          "",
          `<include lang="json" meta='hopper-config title="hopper.json"'>../examples/sample.json</include>`,
        ].join("\n"),
        "utf-8"
      );

      const issues = validateExamplesInDirectory({ docsDir, examplesDir });

      expect(issues).toEqual([]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
