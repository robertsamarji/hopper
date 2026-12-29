import type { replaceSource } from "fumadocs-core/mdx-plugins/stringifier";

export type StringifierFile = Parameters<typeof replaceSource>[0];

export type StringifierNode = Parameters<typeof replaceSource>[1];

export interface MdxJsxElementLike {
  name: string | null;
  type: "mdxJsxFlowElement" | "mdxJsxTextElement";
}

const UNWRAPPED_JSX_COMPONENTS = new Set([
  "Accordions",
  "Accordion",
  "Tabs",
  "Tab",
]);

export const filterLlmsElement = (
  node: StringifierNode | MdxJsxElementLike
): boolean | "children-only" => {
  const nodeType: string = node.type;

  if (nodeType !== "mdxJsxFlowElement" && nodeType !== "mdxJsxTextElement") {
    return true;
  }

  const elementName = "name" in node ? node.name : null;

  if (elementName === "AnchorAlias") {
    return false;
  }

  if (elementName !== null && UNWRAPPED_JSX_COMPONENTS.has(elementName)) {
    return "children-only";
  }

  return true;
};
