#!/usr/bin/env bun
import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

export const MAX_RULE_BYTES = 24_000;
export const GENERATED_MARKER_PREFIX = "<!-- Generated from .cursor/rules/";

export type AntigravityFrontmatter =
  | { trigger: "always_on"; description?: string }
  | { trigger: "glob"; globs: string; description?: string }
  | { trigger: "model_decision"; description: string }
  | { trigger: "manual" };

export interface ParsedCursorFrontmatter {
  alwaysApply: boolean;
  globs: string[];
  description?: string;
}

export interface SyncRulesOptions {
  sourceDir: string;
  targetDir: string;
  check?: boolean;
  maxBytes?: number;
}

export interface SyncRulesResult {
  ok: boolean;
  created: string[];
  updated: string[];
  deleted: string[];
  unchanged: string[];
  errors: string[];
}

export interface SplitFrontmatter {
  rawFrontmatter?: string;
  body: string;
}

type YamlScalar = string | number | boolean | null;

type YamlValue = YamlScalar | YamlValue[] | YamlMapping;

interface YamlMapping {
  [key: string]: YamlValue;
}

interface SanitizedLine {
  line: string;
  inGlobsBlock: boolean;
}

interface ExpectedRules {
  errors: string[];
  targetToSource: Map<string, string>;
  expectedFiles: Map<string, string>;
}

interface ClassifiedSync {
  created: string[];
  updated: string[];
  deleted: string[];
  unchanged: string[];
  errors: string[];
}

const FRONTMATTER_REGEX = /^---\n(?:(?<frontmatter>[\s\S]*?)\n)?---(?:\n|$)/u;

const YAML_SPECIAL_START = /^[*&!%@`'"[\]{}>|?:,#-]/u;

const YAML_RESERVED_SCALAR =
  /^(?:true|false|null|~|yes|no|on|off|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|0x[0-9a-fA-F]+|0o[0-7]+)$/iu;

const INLINE_GLOBS_REGEX = /^(?<prefix>globs\s*:\s*)(?<value>.*)$/u;
const GLOB_LIST_ITEM_PREFIX_REGEX = /^\s+-\s+/u;
const GLOB_LIST_ITEM_REGEX = /^(?<prefix>\s+-\s+)(?<value>.*)$/u;
const YAML_COMMENT_LINE_REGEX = /^\s+#/u;

const toPosixPath = (filePath: string): string =>
  filePath.split(path.sep).join("/");

export const buildGeneratedMarker = (sourceRelPath: string): string =>
  `${GENERATED_MARKER_PREFIX}${toPosixPath(sourceRelPath)}. Do not edit directly; run \`bun run rules:sync\`. -->`;

export const splitFrontmatter = (raw: string): SplitFrontmatter => {
  const normalized = raw.replaceAll("\r\n", "\n");
  const match = FRONTMATTER_REGEX.exec(normalized);

  if (match === null) {
    return { body: normalized };
  }

  return {
    rawFrontmatter: match.groups?.frontmatter ?? "",
    body: normalized.slice(match[0].length),
  };
};

export const isGeneratedRuleFile = (content: string): boolean => {
  const { body } = splitFrontmatter(content);

  for (const line of body.split("\n")) {
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      continue;
    }

    return (
      trimmed.startsWith(GENERATED_MARKER_PREFIX) && trimmed.endsWith("-->")
    );
  }

  return false;
};

/**
 * Splits comma-separated glob strings while respecting `{a,b}` brace expansions.
 */
export const splitGlobs = (raw: string): string[] => {
  const result: string[] = [];
  let current = "";
  let braceDepth = 0;

  for (const ch of raw) {
    if (ch === "{") {
      braceDepth += 1;
      current += ch;
    } else if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      current += ch;
    } else if (ch === "," && braceDepth === 0) {
      const trimmed = current.trim();

      if (trimmed.length > 0) {
        result.push(trimmed);
      }

      current = "";
    } else {
      current += ch;
    }
  }

  const tail = current.trim();

  if (tail.length > 0) {
    result.push(tail);
  }

  return result;
};

const isStructuredYamlValue = (value: string): boolean => {
  const [firstChar] = value;

  return (
    firstChar === '"' ||
    firstChar === "'" ||
    firstChar === "[" ||
    firstChar === "|" ||
    firstChar === ">"
  );
};

const sanitizeInlineGlobsLine = (
  line: string,
  match: RegExpExecArray
): SanitizedLine => {
  const prefix = match.groups?.prefix ?? "globs: ";
  const value = (match.groups?.value ?? "").trim();

  if (value.length === 0) {
    return { line, inGlobsBlock: true };
  }

  if (isStructuredYamlValue(value)) {
    return { line, inGlobsBlock: false };
  }

  return {
    line: `${prefix}${JSON.stringify(value)}`,
    inGlobsBlock: false,
  };
};

const sanitizeGlobListItem = (line: string): string => {
  const itemMatch = GLOB_LIST_ITEM_REGEX.exec(line);

  if (itemMatch === null) {
    return line;
  }

  const itemPrefix = itemMatch.groups?.prefix ?? "  - ";
  const itemValue = (itemMatch.groups?.value ?? "").trim();
  const [firstChar] = itemValue;
  const alreadyQuoted = firstChar === '"' || firstChar === "'";

  if (alreadyQuoted || itemValue.length === 0) {
    return line;
  }

  return `${itemPrefix}${JSON.stringify(itemValue)}`;
};

const sanitizeFrontmatterLine = (
  line: string,
  inGlobsBlock: boolean
): SanitizedLine => {
  const inlineGlobsMatch = INLINE_GLOBS_REGEX.exec(line);

  if (inlineGlobsMatch !== null) {
    return sanitizeInlineGlobsLine(line, inlineGlobsMatch);
  }

  if (!inGlobsBlock) {
    return { line, inGlobsBlock: false };
  }

  if (GLOB_LIST_ITEM_PREFIX_REGEX.test(line)) {
    return {
      line: sanitizeGlobListItem(line),
      inGlobsBlock: true,
    };
  }

  if (line.trim().length > 0 && !YAML_COMMENT_LINE_REGEX.test(line)) {
    return { line, inGlobsBlock: false };
  }

  return { line, inGlobsBlock: true };
};

// Cursor `.mdc` files commonly use unquoted globs like `**/*.tsx,**/*.ts` or
// unquoted YAML list items starting with `*`, which fail strict YAML 1.2
// parsers because `*` starts an alias. Quote unquoted glob values before
// handing the frontmatter to `Bun.YAML.parse`.
const sanitizeCursorFrontmatter = (rawFrontmatter: string): string => {
  const lines = rawFrontmatter.split("\n");
  const sanitized: string[] = [];
  let inGlobsBlock = false;

  for (const line of lines) {
    const { inGlobsBlock: nextInGlobsBlock, line: sanitizedLine } =
      sanitizeFrontmatterLine(line, inGlobsBlock);

    inGlobsBlock = nextInGlobsBlock;
    sanitized.push(sanitizedLine);
  }

  return sanitized.join("\n");
};

const isYamlScalar = (value: unknown): value is YamlScalar =>
  value === null ||
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean";

const isYamlValue = (value: unknown): value is YamlValue => {
  if (isYamlScalar(value)) {
    return true;
  }

  if (Array.isArray(value)) {
    return value.every((entry) => isYamlValue(entry));
  }

  if (typeof value !== "object") {
    return false;
  }

  return Object.values(value).every((entry) => isYamlValue(entry));
};

const isYamlMapping = (value: YamlValue): value is YamlMapping => {
  if (value === null || Array.isArray(value)) {
    return false;
  }

  return typeof value === "object";
};

const isBoolean = (value: YamlValue): value is boolean =>
  typeof value === "boolean";

const isString = (value: YamlValue): value is string =>
  typeof value === "string";

const isStringArray = (value: YamlValue): value is string[] =>
  Array.isArray(value) && value.every((entry) => isString(entry));

const parseYamlDocument = (
  rawFrontmatter: string,
  sourceRelPath: string
): YamlValue | null => {
  let parsed: unknown;

  try {
    parsed = Bun.YAML.parse(sanitizeCursorFrontmatter(rawFrontmatter));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Invalid YAML frontmatter in ${sourceRelPath}: ${message}`,
      { cause: error }
    );
  }

  if (parsed === null || parsed === undefined) {
    return null;
  }

  if (!isYamlValue(parsed)) {
    throw new TypeError(
      `Frontmatter in ${sourceRelPath} must be a YAML mapping`
    );
  }

  return parsed;
};

const readAlwaysApply = (
  mapping: YamlMapping,
  sourceRelPath: string
): boolean => {
  const value = mapping.alwaysApply;

  if (value === undefined || value === null) {
    return false;
  }

  if (!isBoolean(value)) {
    throw new TypeError(
      `Field "alwaysApply" in ${sourceRelPath} must be a boolean`
    );
  }

  return value;
};

const readGlobs = (mapping: YamlMapping, sourceRelPath: string): string[] => {
  const value = mapping.globs;

  if (value === undefined || value === null) {
    return [];
  }

  if (isString(value)) {
    return splitGlobs(value);
  }

  if (!isStringArray(value)) {
    throw new TypeError(
      `Field "globs" in ${sourceRelPath} must be a string or string array`
    );
  }

  const globs: string[] = [];

  for (const entry of value) {
    globs.push(...splitGlobs(entry));
  }

  return globs;
};

const readDescription = (
  mapping: YamlMapping,
  sourceRelPath: string
): string | undefined => {
  const value = mapping.description;

  if (value === undefined || value === null) {
    return undefined;
  }

  if (!isString(value)) {
    throw new TypeError(
      `Field "description" in ${sourceRelPath} must be a string`
    );
  }

  const trimmed = value.trim();

  if (trimmed.length === 0) {
    return undefined;
  }

  return trimmed;
};

export const parseCursorFrontmatter = (
  rawFrontmatter: string | undefined,
  sourceRelPath: string
): ParsedCursorFrontmatter => {
  if (rawFrontmatter === undefined || rawFrontmatter.trim().length === 0) {
    return { alwaysApply: false, globs: [] };
  }

  const parsed = parseYamlDocument(rawFrontmatter, sourceRelPath);

  if (parsed === null) {
    return { alwaysApply: false, globs: [] };
  }

  if (!isYamlMapping(parsed)) {
    throw new TypeError(
      `Frontmatter in ${sourceRelPath} must be a YAML mapping`
    );
  }

  const alwaysApply = readAlwaysApply(parsed, sourceRelPath);
  const globs = readGlobs(parsed, sourceRelPath);
  const description = readDescription(parsed, sourceRelPath);

  if (description === undefined) {
    return { alwaysApply, globs };
  }

  return { alwaysApply, globs, description };
};

export const translateFrontmatter = (
  cursor: ParsedCursorFrontmatter
): AntigravityFrontmatter => {
  if (cursor.alwaysApply) {
    if (cursor.description === undefined) {
      return { trigger: "always_on" };
    }

    return { trigger: "always_on", description: cursor.description };
  }

  if (cursor.globs.length > 0) {
    const globs = cursor.globs.join(",");

    if (cursor.description === undefined) {
      return { trigger: "glob", globs };
    }

    return { trigger: "glob", globs, description: cursor.description };
  }

  if (cursor.description !== undefined) {
    return { trigger: "model_decision", description: cursor.description };
  }

  return { trigger: "manual" };
};

const formatYamlScalar = (value: string): string => {
  const needsQuoting =
    value.length === 0 ||
    value !== value.trim() ||
    value.includes("\n") ||
    value.includes("\r") ||
    value.includes(": ") ||
    value.includes(" #") ||
    value.endsWith(":") ||
    YAML_SPECIAL_START.test(value) ||
    YAML_RESERVED_SCALAR.test(value);

  if (needsQuoting) {
    return JSON.stringify(value);
  }

  return value;
};

export const serializeFrontmatter = (
  frontmatter: AntigravityFrontmatter
): string => {
  const lines: string[] = [`trigger: ${frontmatter.trigger}`];

  if (frontmatter.trigger === "glob") {
    lines.push(`globs: ${formatYamlScalar(frontmatter.globs)}`);
  }

  if (
    (frontmatter.trigger === "always_on" ||
      frontmatter.trigger === "glob" ||
      frontmatter.trigger === "model_decision") &&
    frontmatter.description !== undefined
  ) {
    lines.push(`description: ${formatYamlScalar(frontmatter.description)}`);
  }

  return `---\n${lines.join("\n")}\n---`;
};

export const flattenRuleFilename = (sourceRelPath: string): string => {
  const posix = toPosixPath(sourceRelPath);
  const withoutExt = posix.endsWith(".mdc") ? posix.slice(0, -4) : posix;

  return `${withoutExt.split("/").join("-")}.md`;
};

export const translateRuleContent = (
  rawMdc: string,
  sourceRelPath: string
): string => {
  const { rawFrontmatter, body } = splitFrontmatter(rawMdc);
  const parsed = parseCursorFrontmatter(rawFrontmatter, sourceRelPath);
  const frontmatter = translateFrontmatter(parsed);
  const header = serializeFrontmatter(frontmatter);
  const marker = buildGeneratedMarker(sourceRelPath);

  if (body.length === 0) {
    return `${header}\n${marker}\n`;
  }

  return `${header}\n${marker}\n${body}`;
};

const pathExists = async (targetPath: string): Promise<boolean> => {
  try {
    await stat(targetPath);

    return true;
  } catch {
    return false;
  }
};

const collectMdcFiles = async (
  rootDir: string,
  currentDir = rootDir
): Promise<string[]> => {
  if (!(await pathExists(currentDir))) {
    return [];
  }

  const entries = await readdir(currentDir, { withFileTypes: true });

  const nested = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = path.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        return await collectMdcFiles(rootDir, fullPath);
      }

      if (entry.isFile() && entry.name.endsWith(".mdc")) {
        return [toPosixPath(path.relative(rootDir, fullPath))];
      }

      return [];
    })
  );

  const files = nested.flat();
  files.sort();

  return files;
};

const renderSourceRule = async (
  sourceDir: string,
  relPath: string,
  maxBytes: number
): Promise<{ targetName: string; content: string } | { error: string }> => {
  const targetName = flattenRuleFilename(relPath);
  const sourceFullPath = path.join(sourceDir, ...relPath.split("/"));
  const rawMdc = await readFile(sourceFullPath, "utf-8");

  let rendered: string;

  try {
    rendered = translateRuleContent(rawMdc, relPath);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  const byteSize = Buffer.byteLength(rendered, "utf-8");

  if (byteSize > maxBytes) {
    return {
      error: `Generated rule "${targetName}" (from "${relPath}") is ${byteSize} bytes, exceeding the ${maxBytes}-byte Antigravity cap`,
    };
  }

  return { targetName, content: rendered };
};

const collectExpectedRules = async (
  sourceDir: string,
  sourceFiles: string[],
  maxBytes: number
): Promise<ExpectedRules> => {
  const errors: string[] = [];
  const targetToSource = new Map<string, string>();
  const expectedFiles = new Map<string, string>();

  const renderedRules = await Promise.all(
    sourceFiles.map(async (relPath) => ({
      relPath,
      rendered: await renderSourceRule(sourceDir, relPath, maxBytes),
    }))
  );

  for (const { relPath, rendered } of renderedRules) {
    const targetName = flattenRuleFilename(relPath);
    const existingSource = targetToSource.get(targetName);

    if (existingSource !== undefined) {
      errors.push(
        `Flattened filename collision: "${existingSource}" and "${relPath}" both map to "${targetName}"`
      );
      continue;
    }

    targetToSource.set(targetName, relPath);

    if ("error" in rendered) {
      errors.push(rendered.error);
      continue;
    }

    expectedFiles.set(rendered.targetName, rendered.content);
  }

  return { errors, targetToSource, expectedFiles };
};

const readExistingTargetFiles = async (
  targetDir: string
): Promise<Map<string, string>> => {
  const existingTargetFiles = new Map<string, string>();

  if (!(await pathExists(targetDir))) {
    return existingTargetFiles;
  }

  const entries = await readdir(targetDir, { withFileTypes: true });

  const markdownEntries = entries.filter(
    (entry) => entry.isFile() && entry.name.endsWith(".md")
  );

  const loaded = await Promise.all(
    markdownEntries.map(async (entry) => {
      const content = await readFile(path.join(targetDir, entry.name), "utf-8");

      return { name: entry.name, content };
    })
  );

  for (const file of loaded) {
    existingTargetFiles.set(file.name, file.content);
  }

  return existingTargetFiles;
};

const classifySync = (
  expectedFiles: Map<string, string>,
  existingTargetFiles: Map<string, string>,
  targetToSource: Map<string, string>
): ClassifiedSync => {
  const created: string[] = [];
  const updated: string[] = [];
  const deleted: string[] = [];
  const unchanged: string[] = [];
  const errors: string[] = [];

  for (const [targetName, expectedContent] of expectedFiles) {
    const existingContent = existingTargetFiles.get(targetName);

    if (existingContent === undefined) {
      created.push(targetName);
    } else if (!isGeneratedRuleFile(existingContent)) {
      const sourceRelPath = targetToSource.get(targetName) ?? targetName;
      errors.push(
        `Refusing to overwrite hand-authored rule "${targetName}" (conflicts with generated output from "${sourceRelPath}")`
      );
    } else if (existingContent === expectedContent) {
      unchanged.push(targetName);
    } else {
      updated.push(targetName);
    }
  }

  for (const [existingName, existingContent] of existingTargetFiles) {
    if (
      !expectedFiles.has(existingName) &&
      isGeneratedRuleFile(existingContent)
    ) {
      deleted.push(existingName);
    }
  }

  created.sort();
  updated.sort();
  deleted.sort();
  unchanged.sort();

  return {
    created,
    updated,
    deleted,
    unchanged,
    errors,
  };
};

const writeSyncChanges = async (
  targetDir: string,
  expectedFiles: Map<string, string>,
  created: string[],
  updated: string[],
  deleted: string[]
): Promise<void> => {
  if (created.length > 0 || updated.length > 0) {
    await mkdir(targetDir, { recursive: true });

    await Promise.all(
      [...created, ...updated].map(async (targetName) => {
        const content = expectedFiles.get(targetName);

        if (content === undefined) {
          return;
        }

        await writeFile(path.join(targetDir, targetName), content, "utf-8");
      })
    );
  }

  await Promise.all(
    deleted.map(async (targetName) => {
      await rm(path.join(targetDir, targetName));
    })
  );
};

export const syncRules = async (
  options: SyncRulesOptions
): Promise<SyncRulesResult> => {
  const {
    sourceDir,
    targetDir,
    check = false,
    maxBytes = MAX_RULE_BYTES,
  } = options;

  const sourceFiles = await collectMdcFiles(sourceDir);
  const expected = await collectExpectedRules(sourceDir, sourceFiles, maxBytes);
  const existingTargetFiles = await readExistingTargetFiles(targetDir);

  const classified = classifySync(
    expected.expectedFiles,
    existingTargetFiles,
    expected.targetToSource
  );

  const errors = [...expected.errors, ...classified.errors];

  if (errors.length > 0) {
    return {
      ok: false,
      created: [],
      updated: [],
      deleted: [],
      unchanged: [],
      errors,
    };
  }

  const { created, updated, deleted, unchanged } = classified;

  if (check) {
    const hasDrift =
      created.length > 0 || updated.length > 0 || deleted.length > 0;

    return { ok: !hasDrift, created, updated, deleted, unchanged, errors };
  }

  await writeSyncChanges(
    targetDir,
    expected.expectedFiles,
    created,
    updated,
    deleted
  );

  return { ok: true, created, updated, deleted, unchanged, errors };
};

const printCheckFailure = (result: SyncRulesResult): void => {
  console.error("Rules in .agents/rules/ are out of sync with .cursor/rules/:");

  for (const file of result.created) {
    console.error(`  missing:  .agents/rules/${file}`);
  }

  for (const file of result.updated) {
    console.error(`  outdated: .agents/rules/${file}`);
  }

  for (const file of result.deleted) {
    console.error(`  stale:    .agents/rules/${file}`);
  }

  console.error("Run `bun run rules:sync` to update.");
};

const printSyncSummary = (result: SyncRulesResult): void => {
  const parts: string[] = [];

  if (result.created.length > 0) {
    parts.push(`${result.created.length} created`);
  }

  if (result.updated.length > 0) {
    parts.push(`${result.updated.length} updated`);
  }

  if (result.deleted.length > 0) {
    parts.push(`${result.deleted.length} deleted`);
  }

  if (result.unchanged.length > 0) {
    parts.push(`${result.unchanged.length} unchanged`);
  }

  const summary = parts.length > 0 ? parts.join(", ") : "no rules found";
  console.log(`Synced .agents/rules/: ${summary}.`);
};

const main = async (): Promise<void> => {
  const args = new Set(process.argv.slice(2));
  const check = args.has("--check");

  const unknownArgs = [...args].filter((arg) => arg !== "--check");

  if (unknownArgs.length > 0) {
    console.error(`Unknown argument(s): ${unknownArgs.join(", ")}`);
    console.error("Usage: bun scripts/sync-rules.ts [--check]");
    process.exit(1);
  }

  const repoRoot = path.resolve(import.meta.dir, "..");
  const sourceDir = path.join(repoRoot, ".cursor", "rules");
  const targetDir = path.join(repoRoot, ".agents", "rules");

  const result = await syncRules({ sourceDir, targetDir, check });

  if (result.errors.length > 0) {
    for (const err of result.errors) {
      console.error(`Error: ${err}`);
    }

    process.exit(1);
  }

  if (check) {
    if (!result.ok) {
      printCheckFailure(result);
      process.exit(1);
    }

    console.log(
      `All ${result.unchanged.length} Antigravity rule(s) in .agents/rules/ are up to date.`
    );

    return;
  }

  printSyncSummary(result);
};

if (import.meta.main) {
  await main();
}
