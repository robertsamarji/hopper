import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { validateHopperConfigText } from "../../../packages/core/src/hopper-config.ts";
import {
  EXPECTED_ROOT_DOCS_PAGES,
  SCHEMA_META_PATTERN,
  extractFencedCodeBlocks,
  validateDocsSchemaSnippet,
} from "./docs-test-utils.ts";

const CONTENT_DIR = path.resolve(import.meta.dir, "../content");
const EXAMPLES_DIR = path.join(CONTENT_DIR, "examples");
const GUIDES_DIR = path.join(CONTENT_DIR, "docs/guides");

const EXPECTED_GUIDE_SLUGS = [
  "configure-non-js-stacks",
  "run-overnight-flows-safely",
  "customize-starter-config",
  "use-slash-commands-and-skills",
  "headless-and-ci-setup",
  "debug-failed-runs",
] as const;

const STACK_FIXTURES = [
  {
    commandPattern: /ruff check/u,
    fileName: "guide-python.json",
  },
  {
    commandPattern: /golangci-lint/u,
    fileName: "guide-go.json",
  },
  {
    commandPattern: /cargo clippy/u,
    fileName: "guide-rust.json",
  },
] as const;

describe("stack guide hopper.json fixtures", () => {
  it("validates all three stack fixtures with validateHopperConfigText and checks model placeholders", async () => {
    const loaded = await Promise.all(
      STACK_FIXTURES.map(async (fixture) => {
        const absolutePath = path.join(EXAMPLES_DIR, fixture.fileName);

        return {
          absolutePath,
          fixture,
          raw: await readFile(absolutePath, "utf-8"),
        };
      })
    );

    for (const { absolutePath, fixture, raw } of loaded) {
      const validation = validateHopperConfigText(raw, {
        configPath: absolutePath,
        projectRoot: path.dirname(absolutePath),
      });

      expect(validation.ok).toBe(true);

      if (validation.ok) {
        expect(validation.config.version).toBe(1);
        expect(validation.config.defaultPipeline).toBe(
          "implement-and-ship-isolated"
        );
        expect(validation.config.workspace.mode).toBe("worktree");
      }

      expect(raw).toContain('"<primary-model-slug>"');
      expect(raw).toContain('"<summarizer-model-slug>"');
      expect(raw).toMatch(fixture.commandPattern);
    }
  });
});

describe("guides navigation, schema snippets, and fenced code block meta tags", () => {
  it("registers all 6 guides in docs and guides meta.json", async () => {
    const [rootMetaRaw, guidesMetaRaw] = await Promise.all([
      readFile(path.join(CONTENT_DIR, "docs/meta.json"), "utf-8"),
      readFile(path.join(GUIDES_DIR, "meta.json"), "utf-8"),
    ]);

    expect(JSON.parse(rootMetaRaw)).toEqual({
      pages: [...EXPECTED_ROOT_DOCS_PAGES],
    });
    expect(JSON.parse(guidesMetaRaw)).toEqual({
      pages: [...EXPECTED_GUIDE_SLUGS],
      title: "Guides",
    });
  });

  it("tags every fenced code block with a verification meta tag and validates all schema-tagged JSON snippets", async () => {
    const guides = await Promise.all(
      EXPECTED_GUIDE_SLUGS.map(async (slug) => ({
        mdx: await readFile(path.join(GUIDES_DIR, `${slug}.mdx`), "utf-8"),
        slug,
      }))
    );

    let validatedSchemaSnippets = 0;

    for (const { mdx } of guides) {
      const blocks = extractFencedCodeBlocks(mdx);

      expect(blocks.length).toBeGreaterThan(0);

      for (const block of blocks) {
        const parts = block.header.split(/\s+/u).filter(Boolean);
        expect(parts.length).toBeGreaterThanOrEqual(2);

        const schemaMatch = SCHEMA_META_PATTERN.exec(block.header);

        if (schemaMatch?.groups?.name !== undefined) {
          expect(
            validateDocsSchemaSnippet(schemaMatch.groups.name, block.body)
          ).toBe(true);
          validatedSchemaSnippets += 1;
        }
      }
    }

    expect(validatedSchemaSnippets).toBe(13);
  });
});
