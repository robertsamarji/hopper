import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { buildExpectedReferenceSurface } from "../../../scripts/docs-check/coverage.ts";
import { validateExamplesInDirectory } from "../../../scripts/docs-check/examples.ts";
import {
  EXPECTED_REFERENCE_DOCS_PAGES,
  LEARN_LINK_PATTERN,
  extractFencedCodeBlocks,
  extractReferenceSections,
} from "./docs-test-utils.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const SCHEMA_PATH = path.join(REPO_ROOT, "schemas/hopper.v1.schema.json");
const CONTENT_DIR = path.resolve(import.meta.dir, "../content/docs");
const CLI_REF_DIR = path.join(CONTENT_DIR, "reference/cli");

const EXPECTED_CLI_SLUGS = [
  "overview",
  "setup",
  "init",
  "issue",
  "flow",
  "runs",
  "upgrade",
  "uninstall",
] as const;

const CLI_REF_H2_ALLOWLIST = new Set([
  "Synopsis",
  "Flags",
  "Options",
  "Subcommands",
  "Output shapes",
  "Exit codes",
  "Failure kinds",
  "Flow stop kinds",
  "Keybindings",
  "Examples",
  "Related",
]);

const ALLOWED_CODE_META_TAGS = new Set(["cli", "not-checked", "output"]);

const EXCLUDED_INTERNAL_FLAGS = [
  "--image-mode",
  "--llms",
  "--llms-full",
] as const;

describe("CLI Reference pages", () => {
  it("registers all 8 CLI Reference pages in navigation meta.json files", async () => {
    const [referenceMetaRaw, cliMetaRaw] = await Promise.all([
      readFile(path.join(CONTENT_DIR, "reference/meta.json"), "utf-8"),
      readFile(path.join(CLI_REF_DIR, "meta.json"), "utf-8"),
    ]);

    expect(JSON.parse(referenceMetaRaw)).toEqual({
      pages: [...EXPECTED_REFERENCE_DOCS_PAGES],
      title: "Reference",
    });
    expect(JSON.parse(cliMetaRaw)).toEqual({
      pages: [...EXPECTED_CLI_SLUGS],
      title: "CLI",
    });
  });

  it("matches live Bunli CLI entries with explicit anchors, allowlisted H2 headings, Learn links, and excludes internal flags", async () => {
    const expectedSurface = buildExpectedReferenceSurface({
      includeCategories: ["cli"],
      schemaPath: SCHEMA_PATH,
    });

    const pages = await Promise.all(
      EXPECTED_CLI_SLUGS.map(async (slug) => ({
        mdx: await readFile(path.join(CLI_REF_DIR, `${slug}.mdx`), "utf-8"),
        slug,
      }))
    );

    let totalEntries = 0;

    for (const { mdx, slug } of pages) {
      for (const internalFlag of EXCLUDED_INTERNAL_FLAGS) {
        expect(mdx).not.toContain(internalFlag);
      }

      const { entries, h2Titles, malformedH3Headings } =
        extractReferenceSections(mdx);

      expect(malformedH3Headings).toEqual([]);

      for (const title of h2Titles) {
        expect(CLI_REF_H2_ALLOWLIST.has(title)).toBe(true);
      }

      const expectedAnchors = expectedSurface.get(`cli/${slug}`);

      expect(expectedAnchors).toBeDefined();
      expect(entries.map((entry) => entry.anchor)).toEqual([
        ...(expectedAnchors ?? []),
      ]);

      for (const entry of entries) {
        expect(LEARN_LINK_PATTERN.test(entry.body)).toBe(true);
      }

      if (slug === "overview") {
        expect(h2Titles).toContain("Exit codes");
        expect(h2Titles).toContain("Failure kinds");
        expect(h2Titles).toContain("Flow stop kinds");
      }

      if (slug === "runs") {
        expect(h2Titles).toContain("Output shapes");
        expect(h2Titles).toContain("Keybindings");
      }

      totalEntries += entries.length;
    }

    expect(totalEntries).toBe(48);
  });

  it("tags every fenced code block explicitly and validates all CLI examples against live Bunli commands", async () => {
    const pages = await Promise.all(
      EXPECTED_CLI_SLUGS.map(async (slug) => ({
        mdx: await readFile(path.join(CLI_REF_DIR, `${slug}.mdx`), "utf-8"),
        slug,
      }))
    );

    for (const { mdx } of pages) {
      const blocks = extractFencedCodeBlocks(mdx);

      expect(blocks.length).toBeGreaterThan(0);

      for (const block of blocks) {
        const parts = block.header.split(/\s+/u).filter(Boolean);
        expect(parts.length).toBeGreaterThanOrEqual(2);

        const [, metaTag] = parts;
        expect(
          metaTag !== undefined && ALLOWED_CODE_META_TAGS.has(metaTag)
        ).toBe(true);
      }
    }

    expect(validateExamplesInDirectory({ docsDir: CLI_REF_DIR })).toEqual([]);
  });
});
