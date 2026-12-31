import { describe, expect, test } from "bun:test";

import type { DocsLinkPage } from "./links.ts";
import {
  buildCurrentUrlManifest,
  mergeAppendOnlyUrlManifest,
  validateUrlManifestAndRedirects,
} from "./url-manifest.ts";

const SAMPLE_PAGES: readonly DocsLinkPage[] = [
  {
    path: "quick-start.mdx",
    url: "/docs/quick-start",
    processedMarkdown: "",
    tocHashes: ["prerequisites", "1-install-hopper"],
    anchorAliases: ["install"],
  },
  {
    path: "learn/why-hopper.mdx",
    url: "/docs/learn/why-hopper",
    processedMarkdown: "",
    tocHashes: ["pipeline", "step"],
    anchorAliases: [],
  },
];

describe("URL Manifest, Redirects & Anchor Aliases validator", () => {
  test("builds a sorted manifest and passes when committed manifest matches current pages", () => {
    const manifest = buildCurrentUrlManifest(SAMPLE_PAGES);

    expect(manifest).toEqual([
      "/docs/learn/why-hopper",
      "/docs/learn/why-hopper#pipeline",
      "/docs/learn/why-hopper#step",
      "/docs/quick-start",
      "/docs/quick-start#1-install-hopper",
      "/docs/quick-start#install",
      "/docs/quick-start#prerequisites",
    ]);

    const issues = validateUrlManifestAndRedirects({
      committedUrls: manifest,
      currentPages: SAMPLE_PAGES,
      redirects: [],
    });

    expect(issues).toEqual([]);
  });

  test("flags unsorted manifests, missing new URLs, and dropped URLs or anchors without redirect or AnchorAlias", () => {
    const issues = validateUrlManifestAndRedirects({
      committedUrls: [
        "/docs/quick-start",
        "/docs/learn/why-hopper",
        "/docs/learn/why-hopper#pipeline",
        "/docs/learn/why-hopper#deleted-anchor",
        "/docs/removed-page",
      ],
      currentPages: SAMPLE_PAGES,
      redirects: [],
    });

    const kinds = issues.map((issue) => issue.kind);

    expect(kinds).toContain("manifest-unsorted");
    expect(kinds).toContain("manifest-missing-url");
    expect(kinds).toContain("dropped-url");
    expect(kinds).toContain("dropped-anchor");
  });

  test("allows dropped pages covered by docs-redirects.json and dropped headings covered by AnchorAlias", () => {
    const merged = mergeAppendOnlyUrlManifest(
      [
        "/docs/old-quick-start",
        "/docs/old-quick-start#old-heading",
        "/docs/quick-start#install",
      ],
      buildCurrentUrlManifest(SAMPLE_PAGES)
    );

    const issues = validateUrlManifestAndRedirects({
      committedUrls: merged,
      currentPages: SAMPLE_PAGES,
      redirects: [
        {
          source: "/docs/old-quick-start",
          destination: "/docs/quick-start",
        },
      ],
    });

    expect(issues).toEqual([]);
  });

  test("rejects broken redirect destinations, redirect chains, active-page collisions, and case-only self-loops", () => {
    const manifest = mergeAppendOnlyUrlManifest(
      [
        "/docs/chain-a",
        "/docs/chain-b",
        "/docs/broken-target",
        "/docs/Quick-Start",
      ],
      buildCurrentUrlManifest(SAMPLE_PAGES)
    );

    const issues = validateUrlManifestAndRedirects({
      committedUrls: manifest,
      currentPages: SAMPLE_PAGES,
      redirects: [
        {
          source: "/docs/broken-target",
          destination: "/docs/does-not-exist",
        },
        {
          source: "/docs/chain-a",
          destination: "/docs/chain-b",
        },
        {
          source: "/docs/chain-b",
          destination: "/docs/quick-start",
        },
        {
          source: "/docs/quick-start",
          destination: "/docs/learn/why-hopper",
        },
        {
          source: "/docs/Quick-Start",
          destination: "/docs/quick-start",
        },
      ],
    });

    const kinds = issues.map((issue) => issue.kind);

    expect(kinds).toContain("redirect-broken-destination");
    expect(kinds).toContain("redirect-chain");
    expect(kinds).toContain("redirect-active-collision");
    expect(kinds).toContain("redirect-self-loop");
  });
});
