import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { render as renderMermaid } from "../../apps/web/node_modules/pele";
import { z } from "../../packages/core/node_modules/zod";
import * as hopperConfigSchemas from "../../packages/core/src/hopper-config-schema.ts";
import type { HopperConfig } from "../../packages/core/src/hopper-config-schema.ts";
import { validateHopperConfigText } from "../../packages/core/src/hopper-config.ts";
import type { HopperConfigValidationIssue } from "../../packages/core/src/hopper-config.ts";
import {
  buildStarterConfig,
  resolveStarterDefaultPipeline,
  STARTER_CONFIG_ISOLATED_PIPELINE,
} from "../../packages/core/src/starter-config/builder.ts";
import type { BuildStarterConfigInput } from "../../packages/core/src/starter-config/builder.ts";
import { buildLiveCliCatalog, validateCliBlock } from "./cli-validator.ts";
import type { CliCatalog } from "./cli-validator.ts";
import {
  collectFilesWithExtension,
  FENCE_CLOSE_PATTERN,
  FENCE_OPEN_PATTERN,
  forEachNonFencedLine,
} from "./fs-and-mdx.ts";

export interface FencedCodeBlock {
  readonly line: number;
  readonly header: string;
  readonly body: string;
}

export interface IncludeDirective {
  readonly line: number;
  readonly lang: string;
  readonly meta: string;
  readonly target: string;
}

export interface ExampleValidationIssue {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

export interface ValidateExamplesDirectoryOptions {
  readonly docsDir: string;
  readonly examplesDir?: string;
  readonly catalog?: CliCatalog;
}

const SCHEMA_META_PATTERN = /\bschema="(?<name>[A-Za-z0-9_]+)"/u;
const TITLE_HOPPER_JSON_PATTERN = /\btitle="hopper\.json"/u;

const INCLUDE_PATTERN = /<include(?<attrs>[^>]*)>(?<target>[^<]+)<\/include>/gu;

const ATTR_LANG_PATTERN = /\blang=["'](?<value>[^"']+)["']/u;
const ATTR_META_DOUBLE_PATTERN = /\bmeta="(?<value>[^"]*)"/u;
const ATTR_META_SINGLE_PATTERN = /\bmeta='(?<value>[^']*)'/u;

const PRIMARY_MODEL_PLACEHOLDER = "<primary-model-slug>";
const SUMMARIZER_MODEL_PLACEHOLDER = "<summarizer-model-slug>";

const buildExportedZodSchemas = (): ReadonlyMap<string, z.ZodType> => {
  const schemas = new Map<string, z.ZodType>();

  for (const [name, value] of Object.entries(hopperConfigSchemas)) {
    if (value instanceof z.ZodType) {
      schemas.set(name, value);
    }
  }

  return schemas;
};

const EXPORTED_ZOD_SCHEMAS = buildExportedZodSchemas();

export const extractFencedCodeBlocks = (mdx: string): FencedCodeBlock[] => {
  const blocks: FencedCodeBlock[] = [];
  const lines = mdx.split(/\r?\n/u);
  let activeHeader: string | null = null;
  let activeStartLine = 0;
  let activeLines: string[] = [];

  for (const [index, line] of lines.entries()) {
    const lineNumber = index + 1;

    if (activeHeader !== null) {
      if (FENCE_CLOSE_PATTERN.test(line)) {
        blocks.push({
          line: activeStartLine,
          header: activeHeader,
          body: activeLines.join("\n"),
        });
        activeHeader = null;
        activeStartLine = 0;
        activeLines = [];
      } else {
        activeLines.push(line);
      }

      continue;
    }

    const match = FENCE_OPEN_PATTERN.exec(line);

    if (match !== null) {
      activeHeader = (match.groups?.header ?? "").trim();
      activeStartLine = lineNumber;
      activeLines = [];
    }
  }

  return blocks;
};

export const extractIncludeDirectives = (mdx: string): IncludeDirective[] => {
  const directives: IncludeDirective[] = [];

  forEachNonFencedLine(mdx, (line, lineNumber) => {
    for (const match of line.matchAll(INCLUDE_PATTERN)) {
      const attrs = match.groups?.attrs ?? "";
      const target = (match.groups?.target ?? "").trim();
      const lang = ATTR_LANG_PATTERN.exec(attrs)?.groups?.value ?? "";

      const meta =
        ATTR_META_SINGLE_PATTERN.exec(attrs)?.groups?.value ??
        ATTR_META_DOUBLE_PATTERN.exec(attrs)?.groups?.value ??
        "";

      directives.push({
        line: lineNumber,
        lang,
        meta: meta.trim(),
        target,
      });
    }
  });

  return directives;
};

const formatHopperConfigIssues = (
  issues: readonly HopperConfigValidationIssue[]
): string =>
  issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");

const validateHopperConfigBlock = (
  rawJson: string,
  fileLabel: string,
  line: number
): ExampleValidationIssue[] => {
  const validation = validateHopperConfigText(rawJson, {
    configPath: fileLabel,
    projectRoot: path.dirname(fileLabel),
  });

  if (validation.ok) {
    return [];
  }

  return [
    {
      file: fileLabel,
      line,
      message: `Invalid hopper-config example (${validation.phase}): ${formatHopperConfigIssues(validation.issues)}`,
    },
  ];
};

const validateZodSchemaBlock = (
  schemaName: string,
  rawJson: string,
  fileLabel: string,
  line: number
): ExampleValidationIssue[] => {
  const schema = EXPORTED_ZOD_SCHEMAS.get(schemaName);

  if (schema === undefined) {
    return [
      {
        file: fileLabel,
        line,
        message: `Unknown Zod schema "${schemaName}" in fenced block meta; must match an exported schema in packages/core/src/hopper-config-schema.ts.`,
      },
    ];
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);

    return [
      {
        file: fileLabel,
        line,
        message: `Invalid JSON in schema="${schemaName}" block: ${detail}`,
      },
    ];
  }

  const result = schema.safeParse(parsed);

  if (result.success) {
    return [];
  }

  const detail = result.error.issues
    .map((issue) => {
      const issuePath = issue.path.length > 0 ? issue.path.join(".") : "<root>";

      return `${issuePath}: ${issue.message}`;
    })
    .join("; ");

  return [
    {
      file: fileLabel,
      line,
      message: `Schema validation failed for "${schemaName}": ${detail}`,
    },
  ];
};

const validateMermaidBlock = (
  chart: string,
  fileLabel: string,
  line: number
): ExampleValidationIssue[] => {
  try {
    const idPrefix = `pele-${createHash("sha256").update(chart).digest("hex").slice(0, 8)}`;
    const rendered = renderMermaid(chart, { idPrefix, responsive: true });

    if (!rendered.svg.includes("<svg")) {
      return [
        {
          file: fileLabel,
          line,
          message: "Mermaid diagram rendered empty or non-SVG output via pele.",
        },
      ];
    }

    return [];
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);

    return [
      {
        file: fileLabel,
        line,
        message: `Mermaid syntax check failed via pele.render(): ${detail}`,
      },
    ];
  }
};

const hasMetaToken = (metaTokens: readonly string[], token: string): boolean =>
  metaTokens.includes(token);

const validateCodeBlock = (
  lang: string,
  meta: string,
  body: string,
  fileLabel: string,
  line: number,
  catalog: CliCatalog
): ExampleValidationIssue[] => {
  if (lang === "mermaid") {
    return validateMermaidBlock(body, fileLabel, line);
  }

  const metaTokens = meta.split(/\s+/u).filter(Boolean);

  if (metaTokens.length === 0) {
    return [
      {
        file: fileLabel,
        line,
        message: `Fenced code block "${lang || "(no language)"}" is missing an explicit meta tag (expected hopper-config, title="hopper.json", schema="<ZodSchemaName>", cli, output, or not-checked).`,
      },
    ];
  }

  if (
    hasMetaToken(metaTokens, "output") ||
    hasMetaToken(metaTokens, "not-checked")
  ) {
    return [];
  }

  if (lang === "json") {
    const schemaMatch = SCHEMA_META_PATTERN.exec(meta);

    if (schemaMatch?.groups?.name !== undefined) {
      return validateZodSchemaBlock(
        schemaMatch.groups.name,
        body,
        fileLabel,
        line
      );
    }

    if (
      hasMetaToken(metaTokens, "hopper-config") ||
      TITLE_HOPPER_JSON_PATTERN.test(meta)
    ) {
      return validateHopperConfigBlock(body, fileLabel, line);
    }
  }

  if ((lang === "bash" || lang === "sh") && hasMetaToken(metaTokens, "cli")) {
    const cliIssues = validateCliBlock(body, catalog);

    return cliIssues.map((issue) => ({
      file: fileLabel,
      line: line + issue.line,
      message: `CLI example error: ${issue.message}`,
    }));
  }

  return [
    {
      file: fileLabel,
      line,
      message: `Unrecognized fenced code block meta tag "${lang} ${meta}". Use hopper-config, title="hopper.json", schema="<ZodSchemaName>", cli, output, or not-checked.`,
    },
  ];
};

export const validateMdxExamples = (
  mdx: string,
  fileLabel: string,
  catalog: CliCatalog = buildLiveCliCatalog()
): ExampleValidationIssue[] => {
  const issues: ExampleValidationIssue[] = [];

  for (const block of extractFencedCodeBlocks(mdx)) {
    const spaceIndex = block.header.search(/\s/u);

    const lang =
      spaceIndex === -1 ? block.header : block.header.slice(0, spaceIndex);

    const meta =
      spaceIndex === -1 ? "" : block.header.slice(spaceIndex + 1).trim();

    issues.push(
      ...validateCodeBlock(
        lang,
        meta,
        block.body,
        fileLabel,
        block.line,
        catalog
      )
    );
  }

  return issues;
};

const deriveStarterConfigInput = (
  config: HopperConfig
): BuildStarterConfigInput | null => {
  const isolated = config.pipelines[STARTER_CONFIG_ISOLATED_PIPELINE];

  if (isolated === undefined || isolated.conversation !== "isolated") {
    return null;
  }

  const checksStep = isolated.steps.find(
    (step) => step.type === "command" && step.name === "checks"
  );

  if (checksStep === undefined || checksStep.type !== "command") {
    return null;
  }

  const commandParts = checksStep.command.split(" && ");

  if (commandParts.length < 3) {
    return null;
  }

  const testCmd = commandParts.at(-1);
  const typecheckCmd = commandParts.at(-2);
  const checkCmd = commandParts.slice(0, -2).join(" && ");

  if (
    checkCmd.length === 0 ||
    typecheckCmd === undefined ||
    typecheckCmd.length === 0 ||
    testCmd === undefined ||
    testCmd.length === 0
  ) {
    return null;
  }

  const defaultPipeline = resolveStarterDefaultPipeline(config.defaultPipeline);

  if (defaultPipeline === null) {
    return null;
  }

  const workspaceSetup =
    config.workspace.mode === "worktree" ? config.workspace.setup : undefined;

  return {
    primaryModel: PRIMARY_MODEL_PLACEHOLDER,
    summarizerModel: SUMMARIZER_MODEL_PLACEHOLDER,
    scripts: {
      check: checkCmd,
      typecheck: typecheckCmd,
      test: testCmd,
    },
    defaultPipeline,
    workspaceSetup,
  };
};

export const validateStarterConfigFixture = (
  rawJson: string,
  fileLabel: string,
  expectedInput?: BuildStarterConfigInput
): ExampleValidationIssue[] => {
  const validation = validateHopperConfigText(rawJson, {
    configPath: fileLabel,
    projectRoot: path.dirname(fileLabel),
  });

  if (!validation.ok) {
    return [
      {
        file: fileLabel,
        line: 1,
        message: `Starter config fixture failed hopper-config validation: ${formatHopperConfigIssues(validation.issues)}`,
      },
    ];
  }

  const input = expectedInput ?? deriveStarterConfigInput(validation.config);

  if (input === null) {
    return [
      {
        file: fileLabel,
        line: 1,
        message:
          "Starter config fixture does not match buildStarterConfig() structure (missing expected pipeline or defaultPipeline).",
      },
    ];
  }

  const expected = buildStarterConfig(input);
  const actualNormalized = `${JSON.stringify(validation.config, null, 2)}\n`;

  if (actualNormalized !== expected.configJson) {
    return [
      {
        file: fileLabel,
        line: 1,
        message:
          "Starter config fixture has drifted from buildStarterConfig() output.",
      },
    ];
  }

  return [];
};

export const validateExamplesInDirectory = (
  options: ValidateExamplesDirectoryOptions
): ExampleValidationIssue[] => {
  const catalog = options.catalog ?? buildLiveCliCatalog();
  const issues: ExampleValidationIssue[] = [];

  for (const mdxPath of collectFilesWithExtension(options.docsDir, ".mdx")) {
    const mdx = readFileSync(mdxPath, "utf-8");
    const relativeLabel = path.relative(options.docsDir, mdxPath);

    issues.push(...validateMdxExamples(mdx, relativeLabel, catalog));

    for (const directive of extractIncludeDirectives(mdx)) {
      const [rawRelativePath] = directive.target.split("#");

      const resolvedPath = path.resolve(
        path.dirname(mdxPath),
        rawRelativePath ?? ""
      );

      let includedContent: string;

      try {
        includedContent = readFileSync(resolvedPath, "utf-8");
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        issues.push({
          file: relativeLabel,
          line: directive.line,
          message: `Failed to read <include> target "${directive.target}": ${detail}`,
        });
        continue;
      }

      issues.push(
        ...validateCodeBlock(
          directive.lang,
          directive.meta,
          includedContent,
          `${relativeLabel} -> ${directive.target}`,
          directive.line,
          catalog
        )
      );
    }
  }

  if (options.examplesDir !== undefined) {
    for (const jsonPath of collectFilesWithExtension(
      options.examplesDir,
      ".json"
    )) {
      const rawJson = readFileSync(jsonPath, "utf-8");
      const baseName = path.basename(jsonPath);

      if (baseName === "starter-config.json") {
        issues.push(...validateStarterConfigFixture(rawJson, baseName));
      } else {
        issues.push(...validateHopperConfigBlock(rawJson, baseName, 1));
      }
    }
  }

  return issues;
};
