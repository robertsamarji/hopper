import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { render } from "pele";

import { validateHopperConfigText } from "../../../packages/core/src/hopper-config.ts";
import { validateStarterConfigFixture } from "../../../scripts/docs-check/examples.ts";
import {
  DOCS_DIR,
  DOCS_EXAMPLES_DIR,
  EXPECTED_ROOT_DOCS_PAGES,
  FULL_LEARN_ORDER,
  LEARN_DOCS_DIR,
  LEARN_ORDER_INDEX,
  SCHEMA_META_PATTERN,
  countAccordions,
  extractFencedCodeBlocks,
  extractHeadingAnchors,
  extractLearnLinkSlugs,
  isAllowedLearnBlockHeader,
  validateDocsSchemaSnippet,
} from "./docs-test-utils.ts";

const PART2_LEARN_SLUGS = [
  "flows-and-filtering",
  "run-store",
  "environment-and-starter-config",
] as const;

const EXPECTED_PART2_HOMES: Record<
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

const EXPECTED_PART2_ACCORDION_COUNTS: Record<
  (typeof PART2_LEARN_SLUGS)[number],
  number
> = {
  "environment-and-starter-config": 4,
  "flows-and-filtering": 3,
  "run-store": 3,
};

describe("Learn Part 2 navigation and hopper.json fixtures", () => {
  it("orders all 7 Learn pages sequentially in learn/meta.json", async () => {
    const [rootMetaRaw, learnMetaRaw] = await Promise.all([
      readFile(path.join(DOCS_DIR, "meta.json"), "utf-8"),
      readFile(path.join(LEARN_DOCS_DIR, "meta.json"), "utf-8"),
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
    const fixturePath = path.join(DOCS_EXAMPLES_DIR, "learn-flow-filter.json");
    const raw = await readFile(fixturePath, "utf-8");

    const validation = validateHopperConfigText(raw, {
      configPath: fixturePath,
      projectRoot: DOCS_EXAMPLES_DIR,
    });

    expect(validation.ok).toBe(true);
    expect(raw).toContain('"<primary-model-slug>"');
    expect(raw).toContain('"<summarizer-model-slug>"');
  });

  it("validates starter-config.json equality against buildStarterConfig()", async () => {
    const fixturePath = path.join(DOCS_EXAMPLES_DIR, "starter-config.json");
    const raw = await readFile(fixturePath, "utf-8");

    expect(validateStarterConfigFixture(raw, "starter-config.json")).toEqual(
      []
    );
    expect(raw).toContain('"<primary-model-slug>"');
    expect(raw).toContain('"<summarizer-model-slug>"');
  });
});

describe("Learn Part 2 pages: Homes, acyclic order, Mermaid #5, Asides, and checked snippets", () => {
  it("defines all Part 2 concept Homes and maintains strict acyclic Learn links", async () => {
    const pages = await Promise.all(
      PART2_LEARN_SLUGS.map(async (slug) => ({
        index: LEARN_ORDER_INDEX.get(slug) ?? -1,
        mdx: await readFile(path.join(LEARN_DOCS_DIR, `${slug}.mdx`), "utf-8"),
        slug,
      }))
    );

    for (const { index, mdx, slug } of pages) {
      expect(extractHeadingAnchors(mdx)).toEqual([
        ...EXPECTED_PART2_HOMES[slug],
      ]);

      for (const targetSlug of extractLearnLinkSlugs(mdx)) {
        const targetIndex = LEARN_ORDER_INDEX.get(targetSlug);

        expect(targetIndex).toBeDefined();
        expect(targetIndex ?? Number.POSITIVE_INFINITY).toBeLessThan(index);
      }

      expect(countAccordions(mdx)).toBe(EXPECTED_PART2_ACCORDION_COUNTS[slug]);
    }
  });

  it("renders Mermaid diagram #5, validates checked blocks, and embeds <include> folds", async () => {
    const pages = await Promise.all(
      PART2_LEARN_SLUGS.map(async (slug) => ({
        mdx: await readFile(path.join(LEARN_DOCS_DIR, `${slug}.mdx`), "utf-8"),
        slug,
      }))
    );

    const mermaidCounts = new Map<string, number>();
    const cliCounts = new Map<string, number>();

    for (const { mdx, slug } of pages) {
      const blocks = extractFencedCodeBlocks(mdx);
      let pageMermaidCount = 0;
      let pageCliCount = 0;

      expect(blocks.length).toBeGreaterThan(0);

      for (const block of blocks) {
        expect(isAllowedLearnBlockHeader(block.header)).toBe(true);

        if (block.header === "mermaid") {
          const rendered = render(block.body, { responsive: true });
          expect(rendered.svg).toContain("<svg");
          pageMermaidCount += 1;
          continue;
        }

        if (block.header === "bash cli" || block.header === "sh cli") {
          pageCliCount += 1;
          continue;
        }

        const schemaMatch = SCHEMA_META_PATTERN.exec(block.header);

        if (schemaMatch?.groups?.name !== undefined) {
          expect(
            validateDocsSchemaSnippet(schemaMatch.groups.name, block.body)
          ).toBe(true);
        }
      }

      mermaidCounts.set(slug, pageMermaidCount);
      cliCounts.set(slug, pageCliCount);
    }

    expect(mermaidCounts.get("flows-and-filtering")).toBe(1);
    expect(mermaidCounts.get("run-store")).toBe(0);
    expect(mermaidCounts.get("environment-and-starter-config")).toBe(0);
    expect(cliCounts.get("run-store")).toBeGreaterThanOrEqual(3);

    const flowsPage = pages.find(
      (page) => page.slug === "flows-and-filtering"
    )?.mdx;

    expect(flowsPage).toContain('<Accordion title="Full hopper.json">');
    expect(flowsPage).toContain(
      '<include lang="json" meta=\'hopper-config title="hopper.json"\'>../../examples/learn-flow-filter.json</include>'
    );

    const envPage = pages.find(
      (page) => page.slug === "environment-and-starter-config"
    )?.mdx;

    expect(envPage).toContain('<Accordion title="Full hopper.json">');
    expect(envPage).toContain(
      '<include lang="json" meta=\'hopper-config title="hopper.json"\'>../../examples/starter-config.json</include>'
    );
  });
});
