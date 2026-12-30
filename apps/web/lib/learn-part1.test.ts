import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { render } from "pele";

import { validateHopperConfigText } from "../../../packages/core/src/hopper-config.ts";
import {
  EXPECTED_ROOT_DOCS_PAGES,
  SCHEMA_META_PATTERN,
  extractFencedCodeBlocks,
  validateDocsSchemaSnippet,
} from "./docs-test-utils.ts";

const CONTENT_DIR = path.resolve(import.meta.dir, "../content");
const DOCS_DIR = path.join(CONTENT_DIR, "docs");
const LEARN_DIR = path.join(DOCS_DIR, "learn");
const EXAMPLES_DIR = path.join(CONTENT_DIR, "examples");

const PART1_LEARN_SLUGS = [
  "why-hopper",
  "steps-and-control-flow",
  "context-and-conversations",
  "hopper-config-and-preflight",
] as const;

const FULL_LEARN_ORDER = [
  ...PART1_LEARN_SLUGS,
  "flows-and-filtering",
  "run-store",
  "environment-and-starter-config",
] as const;

const EXPECTED_HOMES: Record<
  (typeof PART1_LEARN_SLUGS)[number],
  readonly string[]
> = {
  "context-and-conversations": [
    "issue-preamble",
    "conversation-mode",
    "run-context",
  ],
  "hopper-config-and-preflight": ["hopper-config", "preflight"],
  "steps-and-control-flow": [
    "permission-mode",
    "slash-command",
    "outcome-handler",
    "agent-question",
  ],
  "why-hopper": ["pipeline", "step", "run"],
};

const EXPECTED_ACCORDION_COUNTS: Record<
  (typeof PART1_LEARN_SLUGS)[number],
  number
> = {
  "context-and-conversations": 2,
  "hopper-config-and-preflight": 4,
  "steps-and-control-flow": 4,
  "why-hopper": 0,
};

const LEARN_ORDER_INDEX = new Map<string, number>(
  FULL_LEARN_ORDER.map((slug, index) => [slug, index])
);

const LEARN_LINK_PATTERN =
  /\]\(\/docs\/learn\/(?<slug>[a-z0-9-]+)(?:#[^)]+)?\)/gu;

const HEADING_ANCHOR_PATTERN = /^#{2,3}\s+.+\s+\[#(?<anchor>[a-z0-9-]+)\]$/gmu;
const ACCORDION_OPEN_PATTERN = /<Accordion\b/gu;

const isAllowedBlockHeader = (header: string): boolean => {
  if (header === "mermaid" || header === "json hopper-config") {
    return true;
  }

  if (SCHEMA_META_PATTERN.test(header)) {
    return true;
  }

  const parts = header.split(/\s+/u).filter(Boolean);

  if (parts.length < 2) {
    return false;
  }

  const [, metaTag] = parts;

  return metaTag === "cli" || metaTag === "output" || metaTag === "not-checked";
};

describe("Learn Part 1 navigation and minimal hopper.json fixture", () => {
  it("registers Learn in docs/meta.json and pages 1-4 in learn/meta.json", async () => {
    const [rootMetaRaw, learnMetaRaw] = await Promise.all([
      readFile(path.join(DOCS_DIR, "meta.json"), "utf-8"),
      readFile(path.join(LEARN_DIR, "meta.json"), "utf-8"),
    ]);

    expect(JSON.parse(rootMetaRaw)).toEqual({
      pages: [...EXPECTED_ROOT_DOCS_PAGES],
    });
    expect(JSON.parse(learnMetaRaw)).toEqual({
      pages: [...PART1_LEARN_SLUGS],
      title: "Learn",
    });
  });

  it("validates learn-minimal-config.json with validateHopperConfigText and model placeholders", async () => {
    const fixturePath = path.join(EXAMPLES_DIR, "learn-minimal-config.json");
    const raw = await readFile(fixturePath, "utf-8");

    const validation = validateHopperConfigText(raw, {
      configPath: fixturePath,
      projectRoot: EXAMPLES_DIR,
    });

    expect(validation.ok).toBe(true);
    expect(raw).toContain('"<primary-model-slug>"');
    expect(raw).toContain('"<summarizer-model-slug>"');
  });
});

describe("Learn Part 1 pages: Homes, acyclic order, diagrams, Asides, and checked snippets", () => {
  it("defines all canonical concept Homes and maintains strict acyclic Learn links", async () => {
    const pages = await Promise.all(
      PART1_LEARN_SLUGS.map(async (slug, index) => ({
        index,
        mdx: await readFile(path.join(LEARN_DIR, `${slug}.mdx`), "utf-8"),
        slug,
      }))
    );

    for (const { index, mdx, slug } of pages) {
      const anchors = Array.from(
        mdx.matchAll(HEADING_ANCHOR_PATTERN),
        (match) => match.groups?.anchor ?? ""
      );

      for (const expectedHome of EXPECTED_HOMES[slug]) {
        expect(anchors).toContain(expectedHome);
      }

      const learnLinks = Array.from(
        mdx.matchAll(LEARN_LINK_PATTERN),
        (match) => match.groups?.slug ?? ""
      );

      for (const targetSlug of learnLinks) {
        const targetIndex = LEARN_ORDER_INDEX.get(targetSlug);

        expect(targetIndex).toBeDefined();
        expect(targetIndex ?? Number.POSITIVE_INFINITY).toBeLessThan(index);
      }

      const accordionCount = [...mdx.matchAll(ACCORDION_OPEN_PATTERN)].length;

      expect(accordionCount).toBe(EXPECTED_ACCORDION_COUNTS[slug]);
    }
  });

  it("includes required Tabs, <include> fold, schema snippets, and renders all 4 Mermaid diagrams via pele", async () => {
    const pages = await Promise.all(
      PART1_LEARN_SLUGS.map(async (slug) => ({
        mdx: await readFile(path.join(LEARN_DIR, `${slug}.mdx`), "utf-8"),
        slug,
      }))
    );

    const schemasBySlug = new Map<string, string[]>();
    let mermaidCount = 0;

    for (const { mdx, slug } of pages) {
      const blocks = extractFencedCodeBlocks(mdx);
      const schemas: string[] = [];
      let pageMermaidCount = 0;

      expect(blocks.length).toBeGreaterThan(0);

      for (const block of blocks) {
        expect(isAllowedBlockHeader(block.header)).toBe(true);

        if (block.header === "mermaid") {
          const rendered = render(block.body, { responsive: true });
          expect(rendered.svg).toContain("<svg");
          pageMermaidCount += 1;
          mermaidCount += 1;
          continue;
        }

        const schemaMatch = SCHEMA_META_PATTERN.exec(block.header);

        if (schemaMatch?.groups?.name !== undefined) {
          const schemaName = schemaMatch.groups.name;
          expect(validateDocsSchemaSnippet(schemaName, block.body)).toBe(true);
          schemas.push(schemaName);
        }
      }

      expect(pageMermaidCount).toBe(1);
      schemasBySlug.set(slug, schemas);
    }

    expect(mermaidCount).toBe(4);
    expect(schemasBySlug.get("why-hopper")).toContain("PipelineSchema");
    expect(schemasBySlug.get("steps-and-control-flow")).toContain(
      "CommandStepSchema"
    );
    expect(schemasBySlug.get("steps-and-control-flow")).toContain(
      "OnFailHandlerSchema"
    );

    const contextPage = pages.find(
      (page) => page.slug === "context-and-conversations"
    )?.mdx;

    expect(contextPage).toContain("<Tabs");
    expect(contextPage).toContain('<Tab value="isolated">');
    expect(contextPage).toContain('<Tab value="shared">');

    const preflightPage = pages.find(
      (page) => page.slug === "hopper-config-and-preflight"
    )?.mdx;

    expect(preflightPage).toContain(
      '<include lang="json" meta=\'hopper-config title="hopper.json"\'>../../examples/learn-minimal-config.json</include>'
    );
  });
});
