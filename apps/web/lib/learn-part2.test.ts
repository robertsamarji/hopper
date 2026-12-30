import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { render } from "pele";

import { validateHopperConfigText } from "../../../packages/core/src/hopper-config.ts";
import { validateStarterConfigFixture } from "../../../scripts/docs-check/examples.ts";
import {
  EXPECTED_ROOT_DOCS_PAGES,
  FULL_LEARN_ORDER,
  LEARN_ORDER_INDEX,
  SCHEMA_META_PATTERN,
  countLearnAccordions,
  extractFencedCodeBlocks,
  extractLearnHeadingAnchors,
  extractLearnLinkSlugs,
  isAllowedLearnBlockHeader,
  validateDocsSchemaSnippet,
} from "./docs-test-utils.ts";

const CONTENT_DIR = path.resolve(import.meta.dir, "../content");
const DOCS_DIR = path.join(CONTENT_DIR, "docs");
const LEARN_DIR = path.join(DOCS_DIR, "learn");
const EXAMPLES_DIR = path.join(CONTENT_DIR, "examples");

const PART2_LEARN_SLUGS = [
  "flows-and-filtering",
  "run-store",
  "environment-and-starter-config",
] as const;

const EXPECTED_HOMES: Record<
  (typeof PART2_LEARN_SLUGS)[number],
  readonly string[]
> = {
  "environment-and-starter-config": [
    "installation",
    "credentials-store",
    "setup",
    "starter-config",
  ],
  "flows-and-filtering": ["label", "issue-type", "flow-filter", "flow"],
  "run-store": ["run-store"],
};

// Includes `<Accordion title="Full hopper.json">` code folds alongside collapsible Asides.
const EXPECTED_ACCORDION_COUNTS: Record<
  (typeof PART2_LEARN_SLUGS)[number],
  number
> = {
  "environment-and-starter-config": 4,
  "flows-and-filtering": 3,
  "run-store": 3,
};

const EXPECTED_MERMAID_COUNTS: Record<
  (typeof PART2_LEARN_SLUGS)[number],
  number
> = {
  "environment-and-starter-config": 0,
  "flows-and-filtering": 1,
  "run-store": 0,
};

describe("Learn Part 2 navigation and fixtures", () => {
  it("registers all 7 Learn pages sequentially in learn/meta.json", async () => {
    const [rootMetaRaw, learnMetaRaw] = await Promise.all([
      readFile(path.join(DOCS_DIR, "meta.json"), "utf-8"),
      readFile(path.join(LEARN_DIR, "meta.json"), "utf-8"),
    ]);

    expect(JSON.parse(rootMetaRaw)).toEqual({
      pages: [...EXPECTED_ROOT_DOCS_PAGES],
    });
    expect(JSON.parse(learnMetaRaw)).toEqual({
      pages: [...FULL_LEARN_ORDER],
      title: "Learn",
    });
  });

  it("validates learn-flow-filter.json with validateHopperConfigText and model placeholders", async () => {
    const fixturePath = path.join(EXAMPLES_DIR, "learn-flow-filter.json");
    const raw = await readFile(fixturePath, "utf-8");

    const validation = validateHopperConfigText(raw, {
      configPath: fixturePath,
      projectRoot: EXAMPLES_DIR,
    });

    expect(validation.ok).toBe(true);
    expect(raw).toContain('"<primary-model-slug>"');
    expect(raw).toContain('"<summarizer-model-slug>"');
  });

  it("validates starter-config.json matches buildStarterConfig() output", async () => {
    const fixturePath = path.join(EXAMPLES_DIR, "starter-config.json");
    const raw = await readFile(fixturePath, "utf-8");

    expect(validateStarterConfigFixture(raw, "starter-config.json")).toEqual(
      []
    );
    expect(raw).toContain('"<primary-model-slug>"');
    expect(raw).toContain('"<summarizer-model-slug>"');
  });
});

describe("Learn Part 2 pages: Homes, acyclic order, diagram #5, Asides, and checked snippets", () => {
  it("defines all canonical concept Homes and maintains strict acyclic Learn links", async () => {
    const pages = await Promise.all(
      PART2_LEARN_SLUGS.map(async (slug) => ({
        index: LEARN_ORDER_INDEX.get(slug) ?? -1,
        mdx: await readFile(path.join(LEARN_DIR, `${slug}.mdx`), "utf-8"),
        slug,
      }))
    );

    for (const { index, mdx, slug } of pages) {
      const anchors = extractLearnHeadingAnchors(mdx);

      for (const expectedHome of EXPECTED_HOMES[slug]) {
        expect(anchors).toContain(expectedHome);
      }

      for (const targetSlug of extractLearnLinkSlugs(mdx)) {
        const targetIndex = LEARN_ORDER_INDEX.get(targetSlug);

        expect(targetIndex).toBeDefined();
        expect(targetIndex ?? Number.POSITIVE_INFINITY).toBeLessThan(index);
      }

      expect(countLearnAccordions(mdx)).toBe(EXPECTED_ACCORDION_COUNTS[slug]);
    }
  });

  it("includes required <include> folds, bash cli examples, schema snippets, and renders Mermaid #5 via pele", async () => {
    const pages = await Promise.all(
      PART2_LEARN_SLUGS.map(async (slug) => ({
        mdx: await readFile(path.join(LEARN_DIR, `${slug}.mdx`), "utf-8"),
        slug,
      }))
    );

    let totalPart2Mermaid = 0;

    for (const { mdx, slug } of pages) {
      const blocks = extractFencedCodeBlocks(mdx);
      let pageMermaidCount = 0;

      expect(blocks.length).toBeGreaterThan(0);

      for (const block of blocks) {
        expect(isAllowedLearnBlockHeader(block.header)).toBe(true);

        if (block.header === "mermaid") {
          const rendered = render(block.body, { responsive: true });
          expect(rendered.svg).toContain("<svg");
          pageMermaidCount += 1;
          totalPart2Mermaid += 1;
          continue;
        }

        const schemaMatch = SCHEMA_META_PATTERN.exec(block.header);

        if (schemaMatch?.groups?.name !== undefined) {
          const schemaName = schemaMatch.groups.name;
          expect(validateDocsSchemaSnippet(schemaName, block.body)).toBe(true);
        }
      }

      expect(pageMermaidCount).toBe(EXPECTED_MERMAID_COUNTS[slug]);
    }

    expect(totalPart2Mermaid).toBe(1);

    const flowsPage = pages.find(
      (page) => page.slug === "flows-and-filtering"
    )?.mdx;

    expect(flowsPage).toContain(
      '<include lang="json" meta=\'hopper-config title="hopper.json"\'>../../examples/learn-flow-filter.json</include>'
    );

    const runStorePage = pages.find((page) => page.slug === "run-store")?.mdx;

    expect(runStorePage).toContain("```bash cli");

    const envPage = pages.find(
      (page) => page.slug === "environment-and-starter-config"
    )?.mdx;

    expect(envPage).toContain('<Accordion title="Full hopper.json">');
    expect(envPage).toContain(
      '<include lang="json" meta=\'hopper-config title="hopper.json"\'>../../examples/starter-config.json</include>'
    );
  });
});
