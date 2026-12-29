import { describe, expect, it } from "bun:test";

import { Markdown } from "fumadocs-core/content/md";
import { remarkLLMs } from "fumadocs-core/mdx-plugins/remark-llms";
import { remarkMdxMermaid } from "fumadocs-core/mdx-plugins/remark-mdx-mermaid";

import { filterLlmsElement } from "./remark-clean-llms";
import type { StringifierFile, StringifierNode } from "./remark-clean-llms";

interface Position {
  end: { column: number; line: number; offset: number };
  start: { column: number; line: number; offset: number };
}

interface JsxFixtureNode {
  attributes: { name: string; type: "mdxJsxAttribute"; value: string }[];
  children: (StringifierNode | JsxFixtureNode)[];
  name: string;
  position?: Position;
  type: "mdxJsxFlowElement";
}

const spanOf = (source: string, snippet: string, fromIndex = 0): Position => {
  const start = source.indexOf(snippet, fromIndex);

  if (start === -1) {
    throw new Error(`Snippet not found in fixture: ${snippet}`);
  }

  return {
    end: { column: 1, line: 1, offset: start + snippet.length },
    start: { column: 1, line: 1, offset: start },
  };
};

describe("filterLlmsElement", () => {
  it("strips AnchorAlias and unwraps Accordions, Accordion, Tabs, and Tab", () => {
    expect(
      filterLlmsElement({
        name: "AnchorAlias",
        type: "mdxJsxFlowElement",
      })
    ).toBe(false);

    for (const name of ["Accordions", "Accordion", "Tabs", "Tab"]) {
      expect(
        filterLlmsElement({
          name,
          type: "mdxJsxFlowElement",
        })
      ).toBe("children-only");
    }

    expect(
      filterLlmsElement({
        name: "Callout",
        type: "mdxJsxFlowElement",
      })
    ).toBe(true);

    expect(
      filterLlmsElement({
        name: null,
        type: "mdxJsxFlowElement",
      })
    ).toBe(true);
  });

  it("produces clean Markdown with zero raw JSX leakage and preserved mermaid fences", async () => {
    const mermaidBody = "flowchart LR\n  A[Issue] --> B[PR]";
    const mermaidBlock = `\`\`\`mermaid\n${mermaidBody}\n\`\`\``;
    const anchorTag = '<AnchorAlias id="legacy-anchor" />';
    const accordionInner = "Inside the accordion.";
    const accordionBlock = `  <Accordion title="Full hopper.json">\n    ${accordionInner}\n  </Accordion>`;
    const accordionsBlock = `<Accordions>\n${accordionBlock}\n</Accordions>`;
    const tabInner = "Run pytest in CI.";
    const tabBlock = `  <Tab value="Python">\n    ${tabInner}\n  </Tab>`;
    const tabsBlock = `<Tabs items={["Python"]}>\n${tabBlock}\n</Tabs>`;

    const source = [
      "# Overview",
      "",
      anchorTag,
      "",
      accordionsBlock,
      "",
      tabsBlock,
      "",
      mermaidBlock,
      "",
    ].join("\n");

    let capturedMarkdown: unknown;

    const injectMdxJsxNodes =
      () =>
      (tree: { children: (StringifierNode | JsxFixtureNode)[] }): void => {
        tree.children = [
          {
            children: [
              {
                position: spanOf(source, "Overview"),
                type: "text",
                value: "Overview",
              },
            ],
            depth: 1,
            position: spanOf(source, "# Overview"),
            type: "heading",
          },
          {
            attributes: [
              { name: "id", type: "mdxJsxAttribute", value: "legacy-anchor" },
            ],
            children: [],
            name: "AnchorAlias",
            position: spanOf(source, anchorTag),
            type: "mdxJsxFlowElement",
          },
          {
            attributes: [],
            children: [
              {
                attributes: [
                  {
                    name: "title",
                    type: "mdxJsxAttribute",
                    value: "Full hopper.json",
                  },
                ],
                children: [
                  {
                    children: [
                      {
                        position: spanOf(source, accordionInner),
                        type: "text",
                        value: accordionInner,
                      },
                    ],
                    position: spanOf(source, accordionInner),
                    type: "paragraph",
                  },
                ],
                name: "Accordion",
                position: spanOf(source, accordionBlock),
                type: "mdxJsxFlowElement",
              },
            ],
            name: "Accordions",
            position: spanOf(source, accordionsBlock),
            type: "mdxJsxFlowElement",
          },
          {
            attributes: [],
            children: [
              {
                attributes: [
                  { name: "value", type: "mdxJsxAttribute", value: "Python" },
                ],
                children: [
                  {
                    children: [
                      {
                        position: spanOf(source, tabInner),
                        type: "text",
                        value: tabInner,
                      },
                    ],
                    position: spanOf(source, tabInner),
                    type: "paragraph",
                  },
                ],
                name: "Tab",
                position: spanOf(source, tabBlock),
                type: "mdxJsxFlowElement",
              },
            ],
            name: "Tabs",
            position: spanOf(source, tabsBlock),
            type: "mdxJsxFlowElement",
          },
          {
            lang: "mermaid",
            position: spanOf(source, mermaidBlock),
            type: "code",
            value: mermaidBody,
          },
        ];
      };

    const captureMarkdown =
      () =>
      (_tree: StringifierNode, file: StringifierFile): void => {
        capturedMarkdown = file.data.markdown;
      };

    await Markdown({
      children: source,
      remarkPlugins: [
        injectMdxJsxNodes,
        remarkMdxMermaid,
        [
          remarkLLMs,
          {
            _data: true,
            filterElement: filterLlmsElement,
            output: "string",
          },
        ],
        captureMarkdown,
      ],
    });

    expect(capturedMarkdown).toBeDefined();
    expect(capturedMarkdown).not.toContain("<AnchorAlias");
    expect(capturedMarkdown).not.toContain("legacy-anchor");
    expect(capturedMarkdown).not.toContain("<Accordions");
    expect(capturedMarkdown).not.toContain("<Accordion");
    expect(capturedMarkdown).not.toContain("<Tabs");
    expect(capturedMarkdown).not.toContain("<Tab");
    expect(capturedMarkdown).not.toContain("<Mermaid");
    expect(capturedMarkdown).toContain(accordionInner);
    expect(capturedMarkdown).toContain(tabInner);
    expect(capturedMarkdown).toContain(mermaidBlock);
  });
});
