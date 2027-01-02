import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { validateHopperConfigText } from "../../../packages/core/src/hopper-config.ts";
import {
  EXPECTED_REFERENCE_DOCS_PAGES,
  EXPECTED_ROOT_DOCS_PAGES,
  LEARN_LINK_PATTERN,
  SCHEMA_META_PATTERN,
  extractFencedCodeBlocks,
  extractReferenceSections,
  validateDocsSchemaSnippet,
} from "./docs-test-utils.ts";

const CONTENT_DIR = path.resolve(import.meta.dir, "../content/docs");
const CONFIG_REF_DIR = path.join(CONTENT_DIR, "reference/config");

const EXPECTED_CONFIG_SLUGS = [
  "hopper-json",
  "workspace",
  "flow-filter",
  "pipelines-and-steps",
  "outcome-handlers",
] as const;

const EXPECTED_ENTRY_ANCHORS: Record<
  (typeof EXPECTED_CONFIG_SLUGS)[number],
  readonly string[]
> = {
  "flow-filter": [
    "includelabels",
    "excludelabels",
    "skipparentissues",
    "skipblockedissues",
    "skipissueswithopenpr",
    "excludeissuetypes",
    "includelabels-all",
    "includelabels-match-all",
    "includelabels-match-any",
    "excludelabels-none",
    "excludelabels-any",
    "excludeissuetypes-none",
    "excludeissuetypes-any",
  ],
  "hopper-json": [
    "schema",
    "version",
    "defaultpipeline",
    "workspace",
    "flow",
    "pipelines",
  ],
  workspace: [
    "mode",
    "basebranch",
    "copyfiles",
    "setup",
    "cleanup",
    "requirecleanexit",
    "mode-worktree",
    "mode-in-place",
    "basebranch-auto",
    "basebranch-branch",
    "setup-none",
    "setup-command",
    "cleanup-on-success",
    "cleanup-always",
    "cleanup-never",
    "worktree-lifecycle",
    "cli-overrides-and-recovery",
  ],
  "outcome-handlers": [
    "handler-continue",
    "handler-stop",
    "handler-retry",
    "handler-jump",
    "handler-prompt",
    "handler-command",
    "handler-then",
  ],
  "pipelines-and-steps": [
    "conversation",
    "steps",
    "name",
    "type",
    "model",
    "permissions",
    "timeoutseconds",
    "slashcommands",
    "prompt",
    "addtocontext",
    "command",
    "onsuccess",
    "onfail",
    "conversation-isolated",
    "conversation-shared",
    "permissions-plan",
    "permissions-accept-edits",
    "permissions-auto",
    "permissions-dangerously-skip",
    "prompt-inline",
    "prompt-file",
    "addtocontext-none",
    "addtocontext-response",
    "addtocontext-summarize",
    "addtocontext-basic",
    "addtocontext-full",
  ],
};

const CONFIG_REF_H2_ALLOWLIST = new Set([
  "Properties",
  "Variants",
  "Runtime behavior",
  "Allowed actions",
  "JSON Schema",
  "Preflight phases",
  "Referential rules",
  "Examples",
  "Related",
]);

describe("hopper.json Config Reference pages", () => {
  it("registers all 5 Config Reference pages in docs navigation meta.json files", async () => {
    const [rootMetaRaw, referenceMetaRaw, configMetaRaw] = await Promise.all([
      readFile(path.join(CONTENT_DIR, "meta.json"), "utf-8"),
      readFile(path.join(CONTENT_DIR, "reference/meta.json"), "utf-8"),
      readFile(path.join(CONFIG_REF_DIR, "meta.json"), "utf-8"),
    ]);

    expect(JSON.parse(rootMetaRaw)).toEqual({
      pages: [...EXPECTED_ROOT_DOCS_PAGES],
    });
    expect(JSON.parse(referenceMetaRaw)).toEqual({
      pages: [...EXPECTED_REFERENCE_DOCS_PAGES],
      title: "Reference",
    });
    expect(JSON.parse(configMetaRaw)).toEqual({
      pages: [...EXPECTED_CONFIG_SLUGS],
      title: "hopper.json Config",
    });
  });

  it("covers all 69 deduplicated entries with explicit anchors, allowlisted H2 headings, and Learn links", async () => {
    const pages = await Promise.all(
      EXPECTED_CONFIG_SLUGS.map(async (slug) => ({
        mdx: await readFile(path.join(CONFIG_REF_DIR, `${slug}.mdx`), "utf-8"),
        slug,
      }))
    );

    let totalEntries = 0;

    for (const { mdx, slug } of pages) {
      expect(mdx).not.toContain("<AutoTypeTable");
      expect(mdx).not.toContain("@fumadocs/json-schema");
      expect(mdx).not.toContain("<TypeTable");

      const { entries, h2Titles, malformedH3Headings } =
        extractReferenceSections(mdx);

      expect(malformedH3Headings).toEqual([]);

      for (const title of h2Titles) {
        expect(CONFIG_REF_H2_ALLOWLIST.has(title)).toBe(true);
      }

      const foundAnchors = entries.map((entry) => entry.anchor);

      expect(foundAnchors).toEqual([...EXPECTED_ENTRY_ANCHORS[slug]]);
      totalEntries += foundAnchors.length;

      for (const entry of entries) {
        expect(LEARN_LINK_PATTERN.test(entry.body)).toBe(true);
      }
    }

    expect(totalEntries).toBe(69);
  });

  it("tags every fenced code block explicitly and validates all schema and hopper-config blocks", async () => {
    const pages = await Promise.all(
      EXPECTED_CONFIG_SLUGS.map(async (slug) => ({
        mdx: await readFile(path.join(CONFIG_REF_DIR, `${slug}.mdx`), "utf-8"),
        slug,
      }))
    );

    let validatedSchemaBlocks = 0;
    let validatedConfigBlocks = 0;

    for (const { mdx, slug } of pages) {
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
          validatedSchemaBlocks += 1;
          continue;
        }

        if (block.header === "json hopper-config") {
          const validation = validateHopperConfigText(block.body, {
            configPath: path.join(CONFIG_REF_DIR, `${slug}.mdx`),
            projectRoot: CONFIG_REF_DIR,
          });

          expect(validation.ok).toBe(true);
          validatedConfigBlocks += 1;
          continue;
        }

        const [, metaTag] = parts;
        expect(metaTag === "not-checked" || metaTag === "output").toBe(true);
      }
    }

    expect(validatedSchemaBlocks).toBeGreaterThanOrEqual(20);
    expect(validatedConfigBlocks).toBe(1);
  });
});
