import path from "node:path";

import {
  CommandAddToContextSchema,
  CommandStepSchema,
  ContinueActionSchema,
  ExcludeIssueTypesFilterSchema,
  ExcludeLabelsFilterSchema,
  FlowFilterSchema,
  IncludeLabelsFilterSchema,
  IsolatedPipelineSchema,
  IsolatedPromptStepSchema,
  JumpActionSchema,
  OnFailCommandHandlerSchema,
  OnFailHandlerSchema,
  OnFailPromptHandlerSchema,
  OnFailThenSchema,
  OnSuccessHandlerSchema,
  PipelineSchema,
  PipelinesRecordSchema,
  PromptAddToContextSchema,
  PromptSourceSchema,
  RetryActionSchema,
  SharedPipelineSchema,
  SharedPromptStepSchema,
  SlashCommandsSchema,
  StopActionSchema,
  WorkspaceBaseBranchSchema,
  WorkspaceCleanupPolicySchema,
  WorkspaceConfigSchema,
  WorkspaceInPlaceSchema,
  WorkspaceSetupSchema,
  WorkspaceWorktreeSchema,
} from "../../../packages/core/src/hopper-config-schema.ts";

export interface FencedCodeBlock {
  body: string;
  header: string;
}

export interface ReferenceEntrySection {
  anchor: string;
  body: string;
}

export interface ReferenceSections {
  entries: ReferenceEntrySection[];
  h2Titles: string[];
  malformedH3Headings: string[];
}

export const FENCE_OPEN_PATTERN = /^[ \t]*```(?<header>[^\r\n]*)$/u;
export const FENCE_CLOSE_PATTERN = /^[ \t]*```[ \t]*$/u;
export const SCHEMA_META_PATTERN = /\bschema="(?<name>[A-Za-z0-9_]+)"/u;
export const LEARN_LINK_PATTERN = /\]\(\/docs\/learn\/[a-z0-9/#-]+\)/u;

const H2_PATTERN = /^## (?<title>.+)$/u;
const H3_ANCHOR_PATTERN = /^### .+ \[#(?<anchor>[a-z0-9-]+)\]$/u;

export const EXPECTED_ROOT_DOCS_PAGES = [
  "quick-start",
  "learn",
  "guides",
  "reference",
] as const;

export const EXPECTED_REFERENCE_DOCS_PAGES = [
  "cli",
  "config",
  "environment-and-paths",
  "templates-and-xml",
] as const;

export const DOCS_CONTENT_DIR = path.resolve(import.meta.dir, "../content");
export const DOCS_DIR = path.join(DOCS_CONTENT_DIR, "docs");
export const LEARN_DOCS_DIR = path.join(DOCS_DIR, "learn");
export const DOCS_EXAMPLES_DIR = path.join(DOCS_CONTENT_DIR, "examples");

export const FULL_LEARN_ORDER = [
  "why-hopper",
  "steps-and-control-flow",
  "context-and-conversations",
  "hopper-config-and-preflight",
  "flows-and-filtering",
  "run-store",
  "environment-and-starter-config",
] as const;

export const LEARN_ORDER_INDEX = new Map<string, number>(
  FULL_LEARN_ORDER.map((slug, index) => [slug, index])
);

const LEARN_PAGE_LINK_PATTERN =
  /\]\(\/docs\/learn\/(?<slug>[a-z0-9-]+)(?:#[^)]+)?\)/gu;

const HEADING_ANCHOR_PATTERN = /^#{2,3}\s+.+\s+\[#(?<anchor>[a-z0-9-]+)\]$/gmu;
const ACCORDION_OPEN_PATTERN = /<Accordion\b/gu;

export const extractHeadingAnchors = (mdx: string): string[] =>
  Array.from(
    mdx.matchAll(HEADING_ANCHOR_PATTERN),
    (match) => match.groups?.anchor ?? ""
  );

export const extractLearnLinkSlugs = (mdx: string): string[] =>
  Array.from(
    mdx.matchAll(LEARN_PAGE_LINK_PATTERN),
    (match) => match.groups?.slug ?? ""
  );

export const countAccordions = (mdx: string): number =>
  [...mdx.matchAll(ACCORDION_OPEN_PATTERN)].length;

export const isAllowedLearnBlockHeader = (header: string): boolean => {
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

const DOCS_SUB_SCHEMAS = {
  CommandAddToContextSchema,
  CommandStepSchema,
  ContinueActionSchema,
  ExcludeIssueTypesFilterSchema,
  ExcludeLabelsFilterSchema,
  FlowFilterSchema,
  IncludeLabelsFilterSchema,
  IsolatedPipelineSchema,
  IsolatedPromptStepSchema,
  JumpActionSchema,
  OnFailCommandHandlerSchema,
  OnFailHandlerSchema,
  OnFailPromptHandlerSchema,
  OnFailThenSchema,
  OnSuccessHandlerSchema,
  PipelineSchema,
  PipelinesRecordSchema,
  PromptAddToContextSchema,
  PromptSourceSchema,
  RetryActionSchema,
  SharedPipelineSchema,
  SharedPromptStepSchema,
  SlashCommandsSchema,
  StopActionSchema,
  WorkspaceBaseBranchSchema,
  WorkspaceCleanupPolicySchema,
  WorkspaceConfigSchema,
  WorkspaceInPlaceSchema,
  WorkspaceSetupSchema,
  WorkspaceWorktreeSchema,
} as const;

type DocsSubSchemaName = keyof typeof DOCS_SUB_SCHEMAS;

const isDocsSubSchemaName = (name: string): name is DocsSubSchemaName =>
  Object.hasOwn(DOCS_SUB_SCHEMAS, name);

export const validateDocsSchemaSnippet = (
  schemaName: string,
  rawJson: string
): boolean | null => {
  if (!isDocsSubSchemaName(schemaName)) {
    return null;
  }

  return DOCS_SUB_SCHEMAS[schemaName].safeParse(JSON.parse(rawJson)).success;
};

export const extractFencedCodeBlocks = (mdx: string): FencedCodeBlock[] => {
  const blocks: FencedCodeBlock[] = [];
  let activeHeader: string | null = null;
  let activeLines: string[] = [];

  for (const line of mdx.split(/\r?\n/u)) {
    if (activeHeader !== null) {
      if (FENCE_CLOSE_PATTERN.test(line)) {
        blocks.push({
          body: activeLines.join("\n"),
          header: activeHeader,
        });
        activeHeader = null;
        activeLines = [];
      } else {
        activeLines.push(line);
      }

      continue;
    }

    const match = FENCE_OPEN_PATTERN.exec(line);

    if (match !== null) {
      activeHeader = (match.groups?.header ?? "").trim();
      activeLines = [];
    }
  }

  return blocks;
};

export const extractReferenceSections = (mdx: string): ReferenceSections => {
  const h2Titles: string[] = [];
  const entries: ReferenceEntrySection[] = [];
  const malformedH3Headings: string[] = [];

  let inCodeFence = false;
  let activeEntry: { anchor: string; lines: string[] } | null = null;

  const flushEntry = (): void => {
    if (activeEntry !== null) {
      entries.push({
        anchor: activeEntry.anchor,
        body: activeEntry.lines.join("\n"),
      });
      activeEntry = null;
    }
  };

  for (const line of mdx.split(/\r?\n/u)) {
    if (inCodeFence) {
      if (FENCE_CLOSE_PATTERN.test(line)) {
        inCodeFence = false;
      }

      activeEntry?.lines.push(line);
      continue;
    }

    if (FENCE_OPEN_PATTERN.test(line)) {
      inCodeFence = true;
      activeEntry?.lines.push(line);
      continue;
    }

    const h2Match = H2_PATTERN.exec(line);

    if (h2Match?.groups?.title !== undefined) {
      flushEntry();
      h2Titles.push(h2Match.groups.title);
      continue;
    }

    if (line.startsWith("### ")) {
      flushEntry();
      const h3Match = H3_ANCHOR_PATTERN.exec(line);

      if (h3Match?.groups?.anchor === undefined) {
        malformedH3Headings.push(line);
      } else {
        activeEntry = { anchor: h3Match.groups.anchor, lines: [] };
      }

      continue;
    }

    activeEntry?.lines.push(line);
  }

  flushEntry();

  return { entries, h2Titles, malformedH3Headings };
};
