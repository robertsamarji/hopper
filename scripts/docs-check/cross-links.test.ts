import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { validateCrossLinks } from "./cross-links.ts";

const SCHEMA_PATH = path.resolve(
  import.meta.dir,
  "../../schemas/hopper.v1.schema.json"
);

const GLOSSARY_PATH = path.resolve(import.meta.dir, "../../GLOSSARY.md");

const withTempDocs = (
  files: Readonly<Record<string, string>>,
  run: (docsDir: string) => void
): void => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "hopper-cross-links-"));

  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = path.join(tempRoot, relPath);
      mkdirSync(path.dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content, "utf-8");
    }

    run(tempRoot);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
};

describe("Cross-Links & Acyclic Learn Order validator", () => {
  test("requires inline-code unambiguous public symbols in Quick Start, Learn, and Guides to link to Reference", () => {
    withTempDocs(
      {
        "learn/meta.json": JSON.stringify({ pages: ["why-hopper"] }),
        "quick-start.mdx": [
          "---",
          "title: Quick Start",
          "---",
          "",
          "Run [`hopper setup`](/docs/reference/cli/setup) and pass `--dry-run`.",
          "Set `HOPPER_GH_TOKEN` or edit `defaultPipeline`.",
          "Also mention `<hopper-issue>` and `{{issue.number}}`.",
          "",
          "## Headings like `HOPPER_GH_TOKEN` are exempt",
          "",
          "```bash cli",
          "hopper flow --dry-run",
          "```",
        ].join("\n"),
        "learn/why-hopper.mdx": [
          "---",
          "title: Why Hopper",
          "---",
          "",
          "## Pipeline [#pipeline]",
          "",
          "Configure [`defaultPipeline`](/docs/reference/config/hopper-json#defaultpipeline).",
        ].join("\n"),
        "guides/sample.mdx": [
          "---",
          "title: Sample Guide",
          "---",
          "",
          "Use [`hopper flow`](/docs/reference/cli/flow) with [`--limit`](/docs/reference/cli/flow#--limit).",
        ].join("\n"),
      },
      (docsDir) => {
        const issues = validateCrossLinks({
          docsDir,
          schemaPath: SCHEMA_PATH,
          glossaryPath: GLOSSARY_PATH,
        });

        const unlinkedSymbols = issues
          .filter((issue) => issue.kind === "unlinked-symbol")
          .map((issue) => issue.symbol);

        expect(unlinkedSymbols).toEqual([
          "--dry-run",
          "HOPPER_GH_TOKEN",
          "defaultPipeline",
          "<hopper-issue>",
          "{{issue.number}}",
        ]);
      }
    );
  });

  test("requires every ### Reference entry to link to /docs/learn/...", () => {
    withTempDocs(
      {
        "learn/meta.json": JSON.stringify({ pages: ["why-hopper"] }),
        "learn/why-hopper.mdx": "## Pipeline [#pipeline]\n",
        "reference/cli/sample.mdx": [
          "---",
          "title: Sample",
          "---",
          "",
          "## Flags",
          "",
          "### `--good` [#--good]",
          "",
          "Controls the [Pipeline](/docs/learn/why-hopper#pipeline).",
          "",
          "### `--missing-learn` [#--missing-learn]",
          "",
          "Does something without linking to Learn.",
          "",
          "```md not-checked",
          "A [fake link](/docs/learn/why-hopper#pipeline) inside a code fence does not count.",
          "```",
        ].join("\n"),
      },
      (docsDir) => {
        const issues = validateCrossLinks({
          docsDir,
          schemaPath: SCHEMA_PATH,
          glossaryPath: GLOSSARY_PATH,
        });

        const missingLearn = issues.filter(
          (issue) => issue.kind === "reference-missing-learn-link"
        );

        expect(missingLearn).toHaveLength(1);
        expect(missingLearn[0]?.symbol).toBe("--missing-learn");
      }
    );
  });

  test("forbids forward Markdown links inside Learn while allowing self and backward links", () => {
    withTempDocs(
      {
        "learn/meta.json": JSON.stringify({
          pages: ["why-hopper", "steps-and-control-flow", "run-store"],
        }),
        "learn/why-hopper.mdx": [
          "---",
          "title: Why Hopper",
          "---",
          "",
          "## Pipeline [#pipeline]",
          "",
          "Self link to [Step](/docs/learn/why-hopper#step) is fine.",
          "Forward link to [Run Store](/docs/learn/run-store#run-store) is forbidden.",
        ].join("\n"),
        "learn/steps-and-control-flow.mdx": [
          "---",
          "title: Steps",
          "---",
          "",
          "Backward link to [Pipeline](/docs/learn/why-hopper#pipeline) is fine.",
          "Forward link to [Run Store](/docs/learn/run-store) is forbidden.",
        ].join("\n"),
        "learn/run-store.mdx": [
          "---",
          "title: Run Store",
          "---",
          "",
          "Backward link to [Steps](/docs/learn/steps-and-control-flow) is fine.",
        ].join("\n"),
      },
      (docsDir) => {
        const issues = validateCrossLinks({
          docsDir,
          schemaPath: SCHEMA_PATH,
          glossaryPath: GLOSSARY_PATH,
        });

        const forwardLinks = issues.filter(
          (issue) => issue.kind === "learn-forward-link"
        );

        expect(
          forwardLinks.map((issue) => `${issue.file} -> ${issue.symbol}`)
        ).toEqual([
          "learn/steps-and-control-flow.mdx -> run-store",
          "learn/why-hopper.mdx -> run-store",
        ]);
      }
    );
  });

  test("requires unambiguous multi-word GLOSSARY.md terms in Quick Start and Guides to link to their Learn Home on first mention per page", () => {
    withTempDocs(
      {
        "learn/meta.json": JSON.stringify({
          pages: ["steps-and-control-flow", "flows-and-filtering", "run-store"],
        }),
        "learn/steps-and-control-flow.mdx": [
          "## Permission Mode [#permission-mode]",
          "## Outcome Handler [#outcome-handler]",
          "## Agent Question [#agent-question]",
        ].join("\n"),
        "learn/flows-and-filtering.mdx": "## Flow Filter [#flow-filter]\n",
        "learn/run-store.mdx": "## Run Store [#run-store]\n",
        "quick-start.mdx": [
          "---",
          "title: Quick Start",
          "---",
          "",
          "Configure your [Flow Filter](/docs/learn/flows-and-filtering#flow-filter) first.",
          "Later mentions of Flow Filter do not need another link.",
          "Unlinked Run Store on first mention should fail.",
        ].join("\n"),
        "guides/sample.mdx": [
          "---",
          "title: Sample Guide",
          "---",
          "",
          "Set [Permission Modes](/docs/learn/steps-and-control-flow#permission-mode) carefully.",
          "An unlinked **Outcome Handler** should fail.",
          "An [Agent Question](/docs/learn/run-store#run-store) linked to the wrong Learn Home should also fail.",
        ].join("\n"),
      },
      (docsDir) => {
        const issues = validateCrossLinks({
          docsDir,
          schemaPath: SCHEMA_PATH,
          glossaryPath: GLOSSARY_PATH,
        });

        const glossaryIssues = issues.filter(
          (issue) => issue.kind === "unlinked-glossary-term"
        );

        expect(
          glossaryIssues.map((issue) => `${issue.file}: ${issue.symbol}`)
        ).toEqual([
          "quick-start.mdx: Run Store",
          "guides/sample.mdx: Outcome Handler",
          "guides/sample.mdx: Agent Question",
        ]);
      }
    );
  });
});
