import { existsSync, readFileSync } from "node:fs";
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
  HEADING_LINE_PATTERN,
  stripFrontmatter,
} from "./fs-and-mdx.ts";
import {
  checkGlossaryFirstMentions,
  loadMultiWordGlossaryHomes,
} from "./glossary-links.ts";
import { JsonSchemaNodeSchema, parseJsonSchemaFile } from "./json-schema.ts";
import type { JsonSchemaNode } from "./json-schema.ts";

export type CrossLinkIssueKind =
  | "unlinked-symbol"
  | "reference-missing-learn-link"
  | "learn-forward-link"
  | "unlinked-glossary-term";

export interface CrossLinkIssue {
  readonly kind: CrossLinkIssueKind;
  readonly file: string;
  readonly line: number;
  readonly symbol?: string;
  readonly message: string;
}

export interface ValidateCrossLinksOptions {
  readonly docsDir: string;
  readonly schemaPath: string;
  readonly glossaryPath: string;
  readonly catalog?: CliCatalog;
}

const LearnMetaSchema = z.object({
  pages: z.array(z.string()),
});

const H2_HEADING_PATTERN = /^##\s+/u;

const H3_HEADING_PATTERN =
  /^###\s+(?<title>.+?)(?:\s+\[#(?<anchor>[a-z0-9-]+)\])?$/u;

const LEARN_LINK_PATTERN = /\]\(\/docs\/learn\/[a-z0-9/#-]+\)/u;
const INLINE_CODE_PATTERN = /`(?<innerCode>[^`\r\n]+)`/gu;

const LEARN_TARGET_SLUG_PATTERN =
  /\]\(\/docs\/learn\/(?<slug>[a-z0-9-]+)(?:#[^)\s]+)?\)/gu;

const CAMEL_OR_DOLLAR_KEY_PATTERN =
  /^(?:\$[a-z][A-Za-z0-9]*|[a-z]+[A-Z][A-Za-z0-9]*)$/u;

const MARKDOWN_LINK_OR_CODE_PATTERN =
  /\[(?<label>(?:[^[\]`]|`[^`]*`)*)\]\((?<href>[^)\s]+)\)|`(?<code>[^`\r\n]+)`/gu;

const collectUnambiguousSchemaKeys = (
  node: JsonSchemaNode,
  keys: Set<string>
): void => {
  if (node.properties !== undefined) {
    for (const [key, child] of Object.entries(node.properties)) {
      if (CAMEL_OR_DOLLAR_KEY_PATTERN.test(key)) {
        keys.add(key);
      }

      collectUnambiguousSchemaKeys(child, keys);
    }
  }

  if (node.oneOf !== undefined) {
    for (const branch of node.oneOf) {
      collectUnambiguousSchemaKeys(branch, keys);
    }
  }

  if (node.items !== undefined) {
    collectUnambiguousSchemaKeys(node.items, keys);
  }

  if (node.additionalProperties !== undefined) {
    const parsedAdditional = JsonSchemaNodeSchema.safeParse(
      node.additionalProperties
    );

    if (parsedAdditional.success) {
      collectUnambiguousSchemaKeys(parsedAdditional.data, keys);
    }
  }
};

export const buildUnambiguousPublicSymbols = (
  schemaPath: string,
  catalog: CliCatalog = buildLiveCliCatalog()
): ReadonlySet<string> => {
  const symbols = new Set<string>(["--help", "--version", "--format"]);

  for (const [cmdName, cmd] of catalog.commands.entries()) {
    symbols.add(`hopper ${cmdName}`);

    for (const optName of cmd.options.keys()) {
      if (!catalog.internalFlags.has(optName)) {
        symbols.add(`--${optName}`);
      }
    }

    for (const [subName, subCmd] of cmd.subcommands.entries()) {
      symbols.add(`hopper ${cmdName} ${subName}`);

      for (const subOptName of subCmd.options.keys()) {
        if (!catalog.internalFlags.has(subOptName)) {
          symbols.add(`--${subOptName}`);
        }
      }
    }
  }

  for (const entry of PUBLIC_ENV_VARS) {
    symbols.add(entry.name);
  }

  for (const entry of PUBLIC_TEMPLATE_VARS) {
    symbols.add(entry.token);
  }

  for (const entry of PUBLIC_XML_TAGS) {
    symbols.add(`<${entry.tag}>`);
  }

  collectUnambiguousSchemaKeys(parseJsonSchemaFile(schemaPath), symbols);

  return symbols;
};

const checkUnlinkedSymbolsInPage = (
  mdx: string,
  relFile: string,
  symbols: ReadonlySet<string>,
  issues: CrossLinkIssue[]
): void => {
  const { body, lineOffset } = stripFrontmatter(mdx);

  forEachNonFencedLine(body, (line, relativeLine) => {
    const trimmed = line.trim();

    if (
      trimmed.length === 0 ||
      HEADING_LINE_PATTERN.test(trimmed) ||
      trimmed.startsWith("<")
    ) {
      return;
    }

    const lineNumber = relativeLine + lineOffset;

    for (const match of line.matchAll(MARKDOWN_LINK_OR_CODE_PATTERN)) {
      const code = match.groups?.code;

      if (code === undefined) {
        const label = match.groups?.label ?? "";
        const href = match.groups?.href ?? "";

        if (!href.startsWith("/docs/reference/")) {
          for (const innerCodeMatch of label.matchAll(INLINE_CODE_PATTERN)) {
            const innerCode = innerCodeMatch.groups?.innerCode?.trim() ?? "";

            if (symbols.has(innerCode)) {
              issues.push({
                kind: "unlinked-symbol",
                file: relFile,
                line: lineNumber,
                symbol: innerCode,
                message: `Public symbol \`${innerCode}\` links to "${href}" instead of a /docs/reference/... entry.`,
              });
            }
          }
        }

        continue;
      }

      const trimmedCode = code.trim();

      if (symbols.has(trimmedCode)) {
        issues.push({
          kind: "unlinked-symbol",
          file: relFile,
          line: lineNumber,
          symbol: trimmedCode,
          message: `Unlinked public symbol \`${trimmedCode}\` must link to its /docs/reference/... entry.`,
        });
      }
    }
  });
};

const checkReferenceLearnLinks = (
  mdx: string,
  relFile: string,
  issues: CrossLinkIssue[]
): void => {
  const { body, lineOffset } = stripFrontmatter(mdx);

  let activeEntry: {
    anchor: string;
    line: number;
    hasLearnLink: boolean;
  } | null = null;

  const flushEntry = (): void => {
    if (activeEntry !== null && !activeEntry.hasLearnLink) {
      issues.push({
        kind: "reference-missing-learn-link",
        file: relFile,
        line: activeEntry.line,
        symbol: activeEntry.anchor,
        message: `Reference entry "#${activeEntry.anchor}" must include at least one link to /docs/learn/....`,
      });
    }

    activeEntry = null;
  };

  forEachNonFencedLine(body, (line, relativeLine) => {
    const lineNumber = relativeLine + lineOffset;

    if (H2_HEADING_PATTERN.test(line)) {
      flushEntry();

      return;
    }

    const h3Match = H3_HEADING_PATTERN.exec(line);

    if (h3Match !== null) {
      flushEntry();

      const anchor =
        h3Match.groups?.anchor ?? h3Match.groups?.title?.trim() ?? "";

      activeEntry = {
        anchor,
        line: lineNumber,
        hasLearnLink: false,
      };

      return;
    }

    if (activeEntry !== null && LEARN_LINK_PATTERN.test(line)) {
      activeEntry.hasLearnLink = true;
    }
  });

  flushEntry();
};

const loadLearnOrder = (learnDir: string): ReadonlyMap<string, number> => {
  const metaPath = path.join(learnDir, "meta.json");

  if (!existsSync(metaPath)) {
    return new Map();
  }

  const parsed = LearnMetaSchema.parse(
    JSON.parse(readFileSync(metaPath, "utf-8"))
  );

  return new Map(parsed.pages.map((slug, index) => [slug, index]));
};

const checkLearnForwardLinks = (
  mdx: string,
  relFile: string,
  currentSlug: string,
  learnOrder: ReadonlyMap<string, number>,
  issues: CrossLinkIssue[]
): void => {
  const currentIndex = learnOrder.get(currentSlug);

  if (currentIndex === undefined) {
    return;
  }

  const { body, lineOffset } = stripFrontmatter(mdx);

  forEachNonFencedLine(body, (line, relativeLine) => {
    const lineNumber = relativeLine + lineOffset;

    for (const match of line.matchAll(LEARN_TARGET_SLUG_PATTERN)) {
      const targetSlug = match.groups?.slug;

      if (targetSlug === undefined) {
        continue;
      }

      const targetIndex = learnOrder.get(targetSlug);

      if (targetIndex !== undefined && targetIndex > currentIndex) {
        issues.push({
          kind: "learn-forward-link",
          file: relFile,
          line: lineNumber,
          symbol: targetSlug,
          message: `Forward Markdown link from Learn page "${currentSlug}" (#${currentIndex + 1}) to later Learn page "${targetSlug}" (#${targetIndex + 1}).`,
        });
      }
    }
  });
};

export const validateCrossLinks = (
  options: ValidateCrossLinksOptions
): CrossLinkIssue[] => {
  const catalog = options.catalog ?? buildLiveCliCatalog();
  const symbols = buildUnambiguousPublicSymbols(options.schemaPath, catalog);
  const learnDir = path.join(options.docsDir, "learn");

  const glossaryHomes = loadMultiWordGlossaryHomes(
    options.glossaryPath,
    learnDir
  );

  const issues: CrossLinkIssue[] = [];
  const quickStartPath = path.join(options.docsDir, "quick-start.mdx");

  if (existsSync(quickStartPath)) {
    const quickStartMdx = readFileSync(quickStartPath, "utf-8");

    checkUnlinkedSymbolsInPage(
      quickStartMdx,
      "quick-start.mdx",
      symbols,
      issues
    );
    issues.push(
      ...checkGlossaryFirstMentions(
        quickStartMdx,
        "quick-start.mdx",
        glossaryHomes
      )
    );
  }

  const learnOrder = loadLearnOrder(learnDir);

  for (const fullPath of collectFilesWithExtension(learnDir, ".mdx")) {
    const relFile = path
      .relative(options.docsDir, fullPath)
      .split(path.sep)
      .join("/");

    const mdx = readFileSync(fullPath, "utf-8");
    const slug = path.basename(fullPath, ".mdx");

    checkUnlinkedSymbolsInPage(mdx, relFile, symbols, issues);
    checkLearnForwardLinks(mdx, relFile, slug, learnOrder, issues);
  }

  const guidesDir = path.join(options.docsDir, "guides");

  for (const fullPath of collectFilesWithExtension(guidesDir, ".mdx")) {
    const relFile = path
      .relative(options.docsDir, fullPath)
      .split(path.sep)
      .join("/");

    const mdx = readFileSync(fullPath, "utf-8");

    checkUnlinkedSymbolsInPage(mdx, relFile, symbols, issues);
    issues.push(...checkGlossaryFirstMentions(mdx, relFile, glossaryHomes));
  }

  const referenceDir = path.join(options.docsDir, "reference");

  for (const fullPath of collectFilesWithExtension(referenceDir, ".mdx")) {
    const relFile = path
      .relative(options.docsDir, fullPath)
      .split(path.sep)
      .join("/");

    checkReferenceLearnLinks(readFileSync(fullPath, "utf-8"), relFile, issues);
  }

  return issues;
};
