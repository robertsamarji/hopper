import { Accordion, Accordions } from "fumadocs-ui/components/accordion";
import { Tab, Tabs } from "fumadocs-ui/components/tabs";
import defaultMdxComponents from "fumadocs-ui/mdx";
import type { MDXComponents } from "mdx/types";

import { AnchorAlias } from "@/components/mdx/anchor-alias";
import { Mermaid } from "@/components/mdx/mermaid";

export const getMDXComponents = (
  components?: MDXComponents
): MDXComponents => ({
  ...defaultMdxComponents,
  Accordion,
  Accordions,
  AnchorAlias,
  Mermaid,
  Tab,
  Tabs,
  ...components,
});
