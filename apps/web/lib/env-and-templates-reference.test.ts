import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  EXPECTED_REFERENCE_DOCS_PAGES,
  LEARN_LINK_PATTERN,
  extractFencedCodeBlocks,
  extractReferenceSections,
} from "./docs-test-utils.ts";

const CONTENT_DIR = path.resolve(import.meta.dir, "../content/docs");
const REFERENCE_DIR = path.join(CONTENT_DIR, "reference");

const EXPECTED_SLUGS = ["environment-and-paths", "templates-and-xml"] as const;

const EXPECTED_ENTRY_ANCHORS: Record<
  (typeof EXPECTED_SLUGS)[number],
  readonly string[]
> = {
  "environment-and-paths": [
    "hopper-gh-token",
    "gh-token",
    "github-token",
    "hopper-version",
    "hopper-install-dir",
    "hopper-releases-url",
    "hopper-no-update-check",
    "no-color",
    "ci",
    "xdg-data-home",
    "xdg-state-home",
    "xdg-cache-home",
  ],
  "templates-and-xml": [
    "issue-number",
    "hopper-issue",
    "hopper-parent-issue",
    "hopper-run-context",
    "step-context",
    "hopper-trigger-command",
    "hopper-turn",
  ],
};

const EXPECTED_H2_SECTIONS: Record<
  (typeof EXPECTED_SLUGS)[number],
  readonly string[]
> = {
  "environment-and-paths": [
    "Environment variables",
    "GitHub auth precedence",
    "PAT permissions",
    "Local paths",
    "Related",
  ],
  "templates-and-xml": [
    "Template variables",
    "Injected XML tags",
    "Assembly order",
    "Redaction and truncation",
    "Related",
  ],
};

const ALLOWED_CODE_META_TAGS = new Set(["cli", "not-checked", "output"]);

describe("Environment, Paths, Templates & Prompt XML Reference pages", () => {
  it("registers both pages in reference/meta.json", async () => {
    const referenceMetaRaw = await readFile(
      path.join(REFERENCE_DIR, "meta.json"),
      "utf-8"
    );

    expect(JSON.parse(referenceMetaRaw)).toEqual({
      pages: [...EXPECTED_REFERENCE_DOCS_PAGES],
      title: "Reference",
    });
  });

  it("covers all 19 public entries with exact anchors, allowlisted H2 headings, Learn links, and excludes internal env vars", async () => {
    const pages = await Promise.all(
      EXPECTED_SLUGS.map(async (slug) => ({
        mdx: await readFile(path.join(REFERENCE_DIR, `${slug}.mdx`), "utf-8"),
        slug,
      }))
    );

    let totalEntries = 0;

    for (const { mdx, slug } of pages) {
      expect(mdx).not.toContain("HOPPER_INTERNAL_UPDATE_CHECK");

      const { entries, h2Titles, malformedH3Headings } =
        extractReferenceSections(mdx);

      expect(malformedH3Headings).toEqual([]);
      expect(h2Titles).toEqual([...EXPECTED_H2_SECTIONS[slug]]);

      const foundAnchors = entries.map((entry) => entry.anchor);

      expect(foundAnchors).toEqual([...EXPECTED_ENTRY_ANCHORS[slug]]);
      totalEntries += foundAnchors.length;

      for (const entry of entries) {
        expect(LEARN_LINK_PATTERN.test(entry.body)).toBe(true);
      }
    }

    expect(totalEntries).toBe(19);
  });

  it("tags every fenced code block explicitly", async () => {
    const pages = await Promise.all(
      EXPECTED_SLUGS.map(async (slug) => ({
        mdx: await readFile(path.join(REFERENCE_DIR, `${slug}.mdx`), "utf-8"),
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
  });
});
