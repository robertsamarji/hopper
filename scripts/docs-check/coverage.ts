import { readFileSync } from "node:fs";
import path from "node:path";

import { z } from "../../packages/core/node_modules/zod";
import {
  PUBLIC_ENV_VARS,
  PUBLIC_TEMPLATE_VARS,
  PUBLIC_XML_TAGS,
} from "../../packages/core/src/docs-surface.ts";
import { buildLiveCliCatalog } from "./cli-validator.ts";
import type { CliCatalog } from "./cli-validator.ts";
import {
  collectFilesWithExtension,
  forEachNonFencedLine,
} from "./fs-and-mdx.ts";

export type CoverageCategory = "cli" | "config" | "environment" | "templates";

export type CoverageIssueKind =
  | "missing-page"
  | "extra-page"
  | "missing-entry"
  | "extra-entry"
  | "duplicate-entry"
  | "malformed-h3"
  | "disallowed-h2";

export interface CoverageIssue {
  readonly kind: CoverageIssueKind;
  readonly page: string;
  readonly message: string;
}

export interface BuildSurfaceOptions {
  readonly schemaPath: string;
  readonly catalog?: CliCatalog;
  readonly includeCategories?: readonly CoverageCategory[];
}

export interface ValidateCoverageOptions extends BuildSurfaceOptions {
  readonly referenceDir: string;
}

export const REFERENCE_H2_ALLOWLIST: ReadonlySet<string> = new Set([
  "Synopsis",
  "Flags",
  "Options",
  "Subcommands",
  "Properties",
  "Variants",
  "Runtime behavior",
  "Allowed actions",
  "Output shapes",
  "Exit codes",
  "Failure kinds",
  "Flow stop kinds",
  "Keybindings",
  "JSON Schema",
  "Preflight phases",
  "Referential rules",
  "Environment variables",
  "GitHub auth precedence",
  "PAT permissions",
  "Local paths",
  "Template variables",
  "Injected XML tags",
  "Assembly order",
  "Redaction and truncation",
  "Examples",
  "Related",
]);

const NARRATIVE_H2_SECTIONS: ReadonlySet<string> = new Set([
  "Runtime behavior",
]);

const ALL_CATEGORIES: readonly CoverageCategory[] = [
  "cli",
  "config",
  "environment",
  "templates",
];

const H2_PATTERN = /^## (?<title>.+)$/u;
const H3_ANCHOR_PATTERN = /^### .+ \[#(?<anchor>[a-z0-9-]+)\]$/u;

interface JsonSchemaNode {
  readonly properties?: Readonly<Record<string, JsonSchemaNode>>;
  readonly oneOf?: readonly JsonSchemaNode[];
  readonly enum?: readonly (string | number | boolean | null)[];
  readonly const?: string | number | boolean | null;
  readonly items?: JsonSchemaNode;
  readonly additionalProperties?: JsonSchemaNode | boolean;
}

const PrimitiveSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);

const JsonSchemaNodeSchema: z.ZodType<JsonSchemaNode> = z.lazy(() =>
  z.looseObject({
    properties: z.record(z.string(), JsonSchemaNodeSchema).optional(),
    oneOf: z.array(JsonSchemaNodeSchema).optional(),
    enum: z.array(PrimitiveSchema).optional(),
    const: PrimitiveSchema.optional(),
    items: JsonSchemaNodeSchema.optional(),
    additionalProperties: z
      .union([z.boolean(), JsonSchemaNodeSchema])
      .optional(),
  })
);

const StringSchema = z.string();

const getProperty = (
  node: JsonSchemaNode | undefined,
  key: string
): JsonSchemaNode | undefined => node?.properties?.[key];

const getOneOf = (
  node: JsonSchemaNode | undefined
): readonly JsonSchemaNode[] => node?.oneOf ?? [];

const addUnique = (target: string[], value: string): void => {
  if (!target.includes(value)) {
    target.push(value);
  }
};

const toPropertyAnchor = (key: string): string =>
  key.replace(/^\$/u, "").toLowerCase();

const collectConstValues = (
  branches: readonly JsonSchemaNode[],
  discriminatorKey: string
): string[] => {
  const values: string[] = [];

  for (const branch of branches) {
    const parsed = StringSchema.safeParse(
      getProperty(branch, discriminatorKey)?.const
    );

    if (parsed.success) {
      addUnique(values, parsed.data);
    }
  }

  return values;
};

const collectStringEnum = (node: JsonSchemaNode | undefined): string[] => {
  const values: string[] = [];

  for (const item of node?.enum ?? []) {
    const parsed = StringSchema.safeParse(item);

    if (parsed.success) {
      addUnique(values, parsed.data);
    }
  }

  return values;
};

const isPublicDocumentedOption = (
  optName: string,
  internalFlags: ReadonlySet<string>
): boolean =>
  optName !== "help" && optName !== "format" && !internalFlags.has(optName);

const buildCliSurface = (
  catalog: CliCatalog,
  surface: Map<string, string[]>
): void => {
  surface.set("cli/overview", ["--help", "--version", "--format"]);

  for (const [cmdName, cmd] of catalog.commands.entries()) {
    const anchors: string[] = [];

    for (const optName of cmd.options.keys()) {
      if (isPublicDocumentedOption(optName, catalog.internalFlags)) {
        anchors.push(`--${optName}`);
      }
    }

    for (const [subName, subCmd] of cmd.subcommands.entries()) {
      anchors.push(`${cmdName}-${subName}`);

      for (const subOptName of subCmd.options.keys()) {
        if (isPublicDocumentedOption(subOptName, catalog.internalFlags)) {
          anchors.push(`${cmdName}-${subName}-${subOptName}`);
        }
      }
    }

    surface.set(`cli/${cmdName}`, anchors);
  }
};

const buildWorkspaceSurface = (root: JsonSchemaNode): string[] => {
  const workspaceBranches = getOneOf(getProperty(root, "workspace"));
  const anchors: string[] = [];

  for (const branch of workspaceBranches) {
    for (const key of Object.keys(branch.properties ?? {})) {
      addUnique(anchors, toPropertyAnchor(key));
    }
  }

  for (const mode of collectConstValues(workspaceBranches, "mode")) {
    addUnique(anchors, `mode-${mode}`);
  }

  for (const branch of workspaceBranches) {
    for (const mode of collectConstValues(
      getOneOf(getProperty(branch, "baseBranch")),
      "mode"
    )) {
      addUnique(anchors, `basebranch-${mode}`);
    }

    for (const mode of collectConstValues(
      getOneOf(getProperty(branch, "setup")),
      "mode"
    )) {
      addUnique(anchors, `setup-${mode}`);
    }

    for (const policy of collectStringEnum(getProperty(branch, "cleanup"))) {
      addUnique(anchors, `cleanup-${policy}`);
    }
  }

  for (const envEntry of PUBLIC_ENV_VARS) {
    if (
      !envEntry.hasDedicatedHeading &&
      envEntry.referencePage === "reference/config/workspace"
    ) {
      addUnique(anchors, envEntry.anchor);
    }
  }

  return anchors;
};

const buildFlowSurface = (root: JsonSchemaNode): string[] => {
  const flowNode = getProperty(root, "flow");
  const anchors: string[] = [];

  for (const key of Object.keys(flowNode?.properties ?? {})) {
    addUnique(anchors, toPropertyAnchor(key));
  }

  for (const mode of collectConstValues(
    getOneOf(getProperty(flowNode, "includeLabels")),
    "mode"
  )) {
    addUnique(anchors, `includelabels-${mode}`);
  }

  for (const mode of collectConstValues(
    getOneOf(getProperty(flowNode, "excludeLabels")),
    "mode"
  )) {
    addUnique(anchors, `excludelabels-${mode}`);
  }

  for (const mode of collectConstValues(
    getOneOf(getProperty(flowNode, "excludeIssueTypes")),
    "mode"
  )) {
    addUnique(anchors, `excludeissuetypes-${mode}`);
  }

  return anchors;
};

const collectStepBranches = (
  pipelineBranches: readonly JsonSchemaNode[]
): JsonSchemaNode[] => {
  const stepBranches: JsonSchemaNode[] = [];

  for (const branch of pipelineBranches) {
    const stepsProp = getProperty(branch, "steps");

    for (const stepBranch of getOneOf(stepsProp?.items)) {
      stepBranches.push(stepBranch);
    }
  }

  return stepBranches;
};

const buildPipelinesSurface = (
  pipelineBranches: readonly JsonSchemaNode[],
  stepBranches: readonly JsonSchemaNode[]
): string[] => {
  const anchors: string[] = [];

  for (const branch of pipelineBranches) {
    for (const key of Object.keys(branch.properties ?? {})) {
      addUnique(anchors, toPropertyAnchor(key));
    }
  }

  for (const stepBranch of stepBranches) {
    for (const key of Object.keys(stepBranch.properties ?? {})) {
      addUnique(anchors, toPropertyAnchor(key));
    }
  }

  for (const conv of collectConstValues(pipelineBranches, "conversation")) {
    addUnique(anchors, `conversation-${conv}`);
  }

  for (const stepBranch of stepBranches) {
    for (const mode of collectStringEnum(
      getProperty(stepBranch, "permissions")
    )) {
      addUnique(anchors, `permissions-${mode}`);
    }
  }

  for (const stepBranch of stepBranches) {
    for (const source of collectConstValues(
      getOneOf(getProperty(stepBranch, "prompt")),
      "source"
    )) {
      addUnique(anchors, `prompt-${source}`);
    }
  }

  for (const stepBranch of stepBranches) {
    for (const mode of collectConstValues(
      getOneOf(getProperty(stepBranch, "addToContext")),
      "mode"
    )) {
      addUnique(anchors, `addtocontext-${mode}`);
    }
  }

  return anchors;
};

const buildOutcomeHandlersSurface = (
  stepBranches: readonly JsonSchemaNode[]
): string[] => {
  const anchors: string[] = [];
  let hasThen = false;

  for (const stepBranch of stepBranches) {
    for (const handlerKey of ["onSuccess", "onFail"] as const) {
      const handlerBranches = getOneOf(getProperty(stepBranch, handlerKey));

      for (const action of collectConstValues(handlerBranches, "action")) {
        addUnique(anchors, `handler-${action}`);
      }

      for (const handlerBranch of handlerBranches) {
        if (getProperty(handlerBranch, "then") !== undefined) {
          hasThen = true;
        }
      }
    }
  }

  if (hasThen) {
    addUnique(anchors, "handler-then");
  }

  return anchors;
};

const buildConfigSurface = (
  schemaPath: string,
  surface: Map<string, string[]>
): void => {
  const root = JsonSchemaNodeSchema.parse(
    JSON.parse(readFileSync(schemaPath, "utf-8"))
  );

  const topLevelAnchors: string[] = [];

  for (const key of Object.keys(root.properties ?? {})) {
    addUnique(topLevelAnchors, toPropertyAnchor(key));
  }

  surface.set("config/hopper-json", topLevelAnchors);
  surface.set("config/workspace", buildWorkspaceSurface(root));
  surface.set("config/flow-filter", buildFlowSurface(root));

  const additionalProps = getProperty(root, "pipelines")?.additionalProperties;
  const parsedPipelineSchema = JsonSchemaNodeSchema.safeParse(additionalProps);

  const pipelineBranches = parsedPipelineSchema.success
    ? getOneOf(parsedPipelineSchema.data)
    : [];

  const stepBranches = collectStepBranches(pipelineBranches);

  surface.set(
    "config/pipelines-and-steps",
    buildPipelinesSurface(pipelineBranches, stepBranches)
  );
  surface.set(
    "config/outcome-handlers",
    buildOutcomeHandlersSurface(stepBranches)
  );
};

const buildEnvironmentSurface = (surface: Map<string, string[]>): void => {
  const anchors: string[] = [];

  for (const entry of PUBLIC_ENV_VARS) {
    if (
      entry.hasDedicatedHeading &&
      entry.referencePage === "reference/environment-and-paths"
    ) {
      addUnique(anchors, entry.anchor);
    }
  }

  surface.set("environment-and-paths", anchors);
};

const buildTemplatesSurface = (surface: Map<string, string[]>): void => {
  const anchors: string[] = [];

  for (const entry of PUBLIC_TEMPLATE_VARS) {
    addUnique(anchors, entry.anchor);
  }

  for (const entry of PUBLIC_XML_TAGS) {
    addUnique(anchors, entry.anchor);
  }

  surface.set("templates-and-xml", anchors);
};

export const buildExpectedReferenceSurface = (
  options: BuildSurfaceOptions
): Map<string, readonly string[]> => {
  const categories = new Set<CoverageCategory>(
    options.includeCategories ?? ALL_CATEGORIES
  );

  const catalog = options.catalog ?? buildLiveCliCatalog();
  const surface = new Map<string, string[]>();

  if (categories.has("cli")) {
    buildCliSurface(catalog, surface);
  }

  if (categories.has("config")) {
    buildConfigSurface(options.schemaPath, surface);
  }

  if (categories.has("environment")) {
    buildEnvironmentSurface(surface);
  }

  if (categories.has("templates")) {
    buildTemplatesSurface(surface);
  }

  return surface;
};

interface ParsedReferencePage {
  readonly h2Titles: readonly string[];
  readonly h3Anchors: readonly {
    readonly anchor: string;
    readonly section: string | null;
  }[];
  readonly malformedH3s: readonly string[];
}

const parseReferencePage = (mdx: string): ParsedReferencePage => {
  const h2Titles: string[] = [];
  const h3Anchors: { anchor: string; section: string | null }[] = [];
  const malformedH3s: string[] = [];

  let currentH2: string | null = null;

  forEachNonFencedLine(mdx, (line) => {
    const h2Match = H2_PATTERN.exec(line);

    if (h2Match?.groups?.title !== undefined) {
      currentH2 = h2Match.groups.title.trim();
      h2Titles.push(currentH2);

      return;
    }

    if (line.startsWith("### ")) {
      const h3Match = H3_ANCHOR_PATTERN.exec(line);

      if (h3Match?.groups?.anchor === undefined) {
        malformedH3s.push(line);
      } else {
        h3Anchors.push({
          anchor: h3Match.groups.anchor,
          section: currentH2,
        });
      }
    }
  });

  return { h2Titles, h3Anchors, malformedH3s };
};

const collectMdxRelPaths = (baseDir: string): string[] =>
  collectFilesWithExtension(baseDir, ".mdx").map((fullPath) =>
    path
      .relative(baseDir, fullPath)
      .split(path.sep)
      .join("/")
      .replace(/\.mdx$/u, "")
  );

const pageMatchesCategory = (
  pageRelPath: string,
  categories: ReadonlySet<CoverageCategory>
): boolean => {
  if (pageRelPath.startsWith("cli/")) {
    return categories.has("cli");
  }

  if (pageRelPath.startsWith("config/")) {
    return categories.has("config");
  }

  if (pageRelPath === "environment-and-paths") {
    return categories.has("environment");
  }

  if (pageRelPath === "templates-and-xml") {
    return categories.has("templates");
  }

  return true;
};

const validateSingleReferencePage = (
  page: string,
  expectedAnchors: readonly string[],
  mdx: string,
  issues: CoverageIssue[]
): void => {
  const parsed = parseReferencePage(mdx);

  for (const h2 of parsed.h2Titles) {
    if (!REFERENCE_H2_ALLOWLIST.has(h2)) {
      issues.push({
        kind: "disallowed-h2",
        page,
        message: `Disallowed structural heading "## ${h2}" on "${page}.mdx".`,
      });
    }
  }

  for (const badH3 of parsed.malformedH3s) {
    issues.push({
      kind: "malformed-h3",
      page,
      message: `Malformed H3 heading without explicit [#anchor]: "${badH3}".`,
    });
  }

  const expectedSet = new Set(expectedAnchors);
  const seenAnchors = new Set<string>();

  for (const { anchor, section } of parsed.h3Anchors) {
    if (seenAnchors.has(anchor)) {
      issues.push({
        kind: "duplicate-entry",
        page,
        message: `Duplicate Reference entry anchor "#${anchor}" on "${page}.mdx".`,
      });
      continue;
    }

    seenAnchors.add(anchor);

    const isNarrativeSubsection =
      section !== null && NARRATIVE_H2_SECTIONS.has(section);

    if (!expectedSet.has(anchor) && !isNarrativeSubsection) {
      issues.push({
        kind: "extra-entry",
        page,
        message: `Extra Reference entry "#${anchor}" on "${page}.mdx" has no matching live public surface export.`,
      });
    }
  }

  for (const expectedAnchor of expectedAnchors) {
    if (!seenAnchors.has(expectedAnchor)) {
      issues.push({
        kind: "missing-entry",
        page,
        message: `Missing Reference entry "#${expectedAnchor}" on "${page}.mdx".`,
      });
    }
  }
};

export const validateReferenceCoverage = (
  options: ValidateCoverageOptions
): CoverageIssue[] => {
  const categories = new Set<CoverageCategory>(
    options.includeCategories ?? ALL_CATEGORIES
  );

  const expectedSurface = buildExpectedReferenceSurface(options);
  const issues: CoverageIssue[] = [];

  const actualPages = collectMdxRelPaths(options.referenceDir).filter((page) =>
    pageMatchesCategory(page, categories)
  );

  const actualPageSet = new Set(actualPages);

  for (const page of actualPages) {
    if (!expectedSurface.has(page)) {
      issues.push({
        kind: "extra-page",
        page,
        message: `Unexpected Reference page "${page}.mdx" is not mapped to any live public surface.`,
      });
    }
  }

  for (const [page, expectedAnchors] of expectedSurface.entries()) {
    if (!actualPageSet.has(page)) {
      issues.push({
        kind: "missing-page",
        page,
        message: `Missing Reference page "${page}.mdx" for expected public surface entries (${expectedAnchors.length}).`,
      });
      continue;
    }

    const mdx = readFileSync(
      path.join(options.referenceDir, `${page}.mdx`),
      "utf-8"
    );

    validateSingleReferencePage(page, expectedAnchors, mdx, issues);
  }

  return issues;
};
