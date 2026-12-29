import { describe, expect, it } from "bun:test";

import {
  buildViewOptionsLinks,
  createLlmsMdxGetHandler,
  formatLlmPageMarkdown,
  getDocsGitHubUrl,
  getDocsMarkdownUrl,
  getLlmsStaticParams,
  normalizeLlmsSlug,
} from "./llms";
import type { LlmPage } from "./llms";

const createStubPage = (overrides?: Partial<LlmPage>): LlmPage => ({
  data: {
    description: "Run Hopper on your first GitHub issue.",
    getText: async () =>
      await Promise.resolve("Install Hopper and run `hopper setup`.\n"),
    title: "Quick Start",
  },
  url: "/docs/quick-start",
  ...overrides,
});

describe("normalizeLlmsSlug", () => {
  it("strips trailing .md and .txt suffixes from the last segment", () => {
    expect(normalizeLlmsSlug(["quick-start.md"])).toEqual(["quick-start"]);
    expect(normalizeLlmsSlug(["quick-start.txt"])).toEqual(["quick-start"]);
    expect(normalizeLlmsSlug(["guides", "configure-non-js-stacks.md"])).toEqual(
      ["guides", "configure-non-js-stacks"]
    );
    expect(normalizeLlmsSlug(["guides", "debug-failed-runs.txt"])).toEqual([
      "guides",
      "debug-failed-runs",
    ]);
  });

  it("leaves slugs without .md or .txt suffixes unchanged", () => {
    expect(normalizeLlmsSlug(["quick-start"])).toEqual(["quick-start"]);
    expect(normalizeLlmsSlug(["reference", "config", "hopper-json"])).toEqual([
      "reference",
      "config",
      "hopper-json",
    ]);
    expect(normalizeLlmsSlug([])).toEqual([]);
  });
});

describe("formatLlmPageMarkdown", () => {
  it("formats page title, URL, description, and processed Markdown", async () => {
    const markdown = await formatLlmPageMarkdown(createStubPage());

    expect(markdown).toBe(
      "# Quick Start (/docs/quick-start)\n\n> Run Hopper on your first GitHub issue.\n\nInstall Hopper and run `hopper setup`.\n"
    );
  });

  it("omits the description blockquote when description is missing", async () => {
    const markdown = await formatLlmPageMarkdown(
      createStubPage({
        data: {
          getText: async () => await Promise.resolve("Body content."),
          title: "Overview",
        },
        url: "/docs/reference/cli/overview",
      })
    );

    expect(markdown).toBe(
      "# Overview (/docs/reference/cli/overview)\n\nBody content.\n"
    );
  });
});

describe("createLlmsMdxGetHandler", () => {
  const pages = new Map<string, LlmPage>([
    ["quick-start", createStubPage()],
    [
      "guides/configure-non-js-stacks",
      createStubPage({
        data: {
          description: "Configure Python, Go, and Rust stacks.",
          getText: async () =>
            await Promise.resolve(
              "**Full hopper.json**\n\n```json\n{}\n```\n\n```mermaid\nflowchart LR\n  A --> B\n```\n"
            ),
          title: "Configure non-JS stacks",
        },
        url: "/docs/guides/configure-non-js-stacks",
      }),
    ],
  ]);

  const handler = createLlmsMdxGetHandler((slug) => pages.get(slug.join("/")));

  it("resolves .md and .txt suffixes to clean Markdown with text/markdown content type", async () => {
    const mdResponse = await handler(
      new Request("https://hopper.dev/llms.mdx/docs/quick-start.md"),
      { params: Promise.resolve({ slug: ["quick-start.md"] }) }
    );

    expect(mdResponse.status).toBe(200);
    expect(mdResponse.headers.get("content-type")).toBe(
      "text/markdown; charset=utf-8"
    );
    expect(await mdResponse.text()).toContain(
      "# Quick Start (/docs/quick-start)"
    );

    const txtResponse = await handler(
      new Request(
        "https://hopper.dev/llms.mdx/docs/guides/configure-non-js-stacks.txt"
      ),
      {
        params: Promise.resolve({
          slug: ["guides", "configure-non-js-stacks.txt"],
        }),
      }
    );

    expect(txtResponse.status).toBe(200);
    const body = await txtResponse.text();
    expect(body).toContain("**Full hopper.json**");
    expect(body).toContain("```mermaid");
    expect(body).not.toContain("<AnchorAlias");
    expect(body).not.toContain("<Accordion");
  });

  it("returns HTTP 404 on unknown slugs", async () => {
    const response = await handler(
      new Request("https://hopper.dev/llms.mdx/docs/does-not-exist.md"),
      { params: Promise.resolve({ slug: ["does-not-exist.md"] }) }
    );

    expect(response.status).toBe(404);
  });
});

describe("getLlmsStaticParams", () => {
  it("generates .md and .txt static params for every docs slug", () => {
    expect(
      getLlmsStaticParams([
        { slug: ["quick-start"] },
        { slug: ["guides", "debug-failed-runs"] },
      ])
    ).toEqual([
      { slug: ["quick-start.md"] },
      { slug: ["quick-start.txt"] },
      { slug: ["guides", "debug-failed-runs.md"] },
      { slug: ["guides", "debug-failed-runs.txt"] },
    ]);
  });
});

describe("docs page URL helpers", () => {
  it("builds clean Markdown and GitHub URLs", () => {
    expect(getDocsMarkdownUrl("/docs/quick-start")).toBe(
      "/docs/quick-start.md"
    );
    expect(getDocsMarkdownUrl("/docs/guides/debug-failed-runs/")).toBe(
      "/docs/guides/debug-failed-runs.md"
    );
    expect(getDocsGitHubUrl("guides/debug-failed-runs.mdx")).toBe(
      "https://github.com/robertsamarji/hopper/blob/main/apps/web/content/docs/guides/debug-failed-runs.mdx"
    );
  });

  it("builds ViewOptionsPopover links for Markdown, GitHub, and AI assistants", () => {
    const links = buildViewOptionsLinks({
      githubUrl:
        "https://github.com/robertsamarji/hopper/blob/main/apps/web/content/docs/quick-start.mdx",
      markdownUrl: "/docs/quick-start.md",
      siteUrl: "https://hopper.dev",
    });

    expect(links.map((item) => item.label)).toEqual([
      "View as Markdown",
      "Open in GitHub",
      "Open in ChatGPT",
      "Open in Claude",
    ]);
    expect(links[0]?.href).toBe("/docs/quick-start.md");
    expect(links[1]?.href).toBe(
      "https://github.com/robertsamarji/hopper/blob/main/apps/web/content/docs/quick-start.mdx"
    );
    expect(links[2]?.href).toContain("https://chatgpt.com/");
    expect(links[2]?.href).toContain(
      encodeURIComponent("https://hopper.dev/docs/quick-start.md")
    );
    expect(links[3]?.href).toContain("https://claude.ai/new");
    expect(links[3]?.href).toContain(
      encodeURIComponent("https://hopper.dev/docs/quick-start.md")
    );
  });
});
