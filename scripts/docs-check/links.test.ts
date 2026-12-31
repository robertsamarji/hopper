import { describe, expect, test } from "bun:test";

import { extractAnchorAliasIds, validateLinksAndAnchors } from "./links.ts";
import type { DocsLinkPage } from "./links.ts";

describe("Links & Anchors validator", () => {
  test("extracts AnchorAlias IDs from raw MDX while ignoring fenced code blocks", () => {
    const rawMdx = [
      "## Pipeline [#pipeline]",
      "",
      '<AnchorAlias id="legacy-pipeline" />',
      "<AnchorAlias id='old-anchor' />",
      "",
      "```mdx not-checked",
      '<AnchorAlias id="inside-fence" />',
      "```",
    ].join("\n");

    expect(extractAnchorAliasIds(rawMdx)).toEqual([
      "legacy-pipeline",
      "old-anchor",
    ]);
  });

  test("validates internal page links, heading toc anchors, and AnchorAlias IDs via next-validate-link", async () => {
    const pages: DocsLinkPage[] = [
      {
        path: "learn/why-hopper.mdx",
        url: "/docs/learn/why-hopper",
        processedMarkdown: [
          "See [Quick Start](/docs/quick-start) and [Legacy Alias](/docs/learn/why-hopper#legacy-pipeline).",
          "External link [GitHub](https://github.com/robertsamarji/hopper) is skipped when checkExternal is false.",
          "Broken page [Missing](/docs/learn/does-not-exist).",
          "Broken anchor [Bad Anchor](/docs/quick-start#no-such-heading).",
        ].join("\n"),
        tocHashes: ["pipeline", "step"],
        anchorAliases: ["legacy-pipeline"],
      },
      {
        path: "quick-start.mdx",
        url: "/docs/quick-start",
        processedMarkdown:
          "Back to [Pipeline](/docs/learn/why-hopper#pipeline) and [Home](/).",
        tocHashes: ["prerequisites"],
        anchorAliases: [],
      },
    ];

    const issues = await validateLinksAndAnchors(pages);

    expect(
      issues.map((issue) => `${issue.file}: ${issue.url} (${issue.reason})`)
    ).toEqual([
      "learn/why-hopper.mdx: /docs/learn/does-not-exist (not-found)",
      "learn/why-hopper.mdx: /docs/quick-start#no-such-heading (invalid-fragment)",
    ]);
  });
});
