#!/usr/bin/env bun
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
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

const FRONTMATTER_REGEX = /^---\n(?:([\s\S]*?)\n)?---(?:\n|$)/;

const YAML_SPECIAL_START = /^[*&!%@`'"[\]{}>|?:,#-]/;
const YAML_RESERVED_SCALAR = /^(?:true|false|null|~|yes|no|on|off|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|0x[0-9a-fA-F]+|0o[0-7]+)$/i;

function toPosixPath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

export function buildGeneratedMarker(sourceRelPath: string): string {
  return `${GENERATED_MARKER_PREFIX}${toPosixPath(sourceRelPath)}. Do not edit directly; run \`bun run rules:sync\`. -->`;
}

export function splitFrontmatter(raw: string): {
  rawFrontmatter?: string;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, "\n");
  const match = FRONTMATTER_REGEX.exec(normalized);
  if (!match) {
    return { body: normalized };
  }
  return {
    rawFrontmatter: match[1] ?? "",
    body: normalized.slice(match[0].length),
  };
}

export function isGeneratedRuleFile(content: string): boolean {
  const { body } = splitFrontmatter(content);
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    return trimmed.startsWith(GENERATED_MARKER_PREFIX) && trimmed.endsWith("-->");
  }
  return false;
}

/**
 * Splits comma-separated glob strings while respecting `{a,b}` brace expansions.
 */
export function splitGlobs(raw: string): string[] {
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
      if (trimmed.length > 0) result.push(trimmed);
      current = "";
    } else {
      current += ch;
    }
  }

  const tail = current.trim();
  if (tail.length > 0) result.push(tail);
  return result;
}

// Cursor `.mdc` files commonly use unquoted globs like `**/*.tsx,**/*.ts` or
// unquoted YAML list items starting with `*`, which fail strict YAML 1.2
// parsers because `*` starts an alias. Quote unquoted glob values before
// handing the frontmatter to `Bun.YAML.parse`.
function sanitizeCursorFrontmatter(rawFrontmatter: string): string {
  const lines = rawFrontmatter.split("\n");
  const sanitized: string[] = [];
  let inGlobsBlock = false;

  for (const line of lines) {
    const inlineGlobsMatch = /^(globs\s*:\s*)(.*)$/.exec(line);
    if (inlineGlobsMatch) {
      const prefix = inlineGlobsMatch[1] ?? "globs: ";
      const value = (inlineGlobsMatch[2] ?? "").trim();
      if (value.length === 0) {
        inGlobsBlock = true;
        sanitized.push(line);
      } else {
        inGlobsBlock = false;
        const firstChar = value[0];
        const alreadyStructured =
          firstChar === '"' ||
          firstChar === "'" ||
          firstChar === "[" ||
          firstChar === "|" ||
          firstChar === ">";
        sanitized.push(alreadyStructured ? line : `${prefix}${JSON.stringify(value)}`);
      }
      continue;
    }

    if (inGlobsBlock) {
      if (/^\s+-\s+/.test(line)) {
        const itemMatch = /^(\s+-\s+)(.*)$/.exec(line);
        if (itemMatch) {
          const itemPrefix = itemMatch[1] ?? "  - ";
          const itemValue = (itemMatch[2] ?? "").trim();
          const firstChar = itemValue[0];
          const alreadyQuoted = firstChar === '"' || firstChar === "'";
          sanitized.push(
            alreadyQuoted || itemValue.length === 0
              ? line
              : `${itemPrefix}${JSON.stringify(itemValue)}`,
          );
          continue;
        }
      } else if (line.trim().length > 0 && !/^\s+#/.test(line)) {
        inGlobsBlock = false;
      }
    }

    sanitized.push(line);
  }

  return sanitized.join("\n");
}

export function parseCursorFrontmatter(
  rawFrontmatter: string | undefined,
  sourceRelPath: string,
): ParsedCursorFrontmatter {
  if (rawFrontmatter === undefined || rawFrontmatter.trim().length === 0) {
    return { alwaysApply: false, globs: [] };
  }

  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(sanitizeCursorFrontmatter(rawFrontmatter));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid YAML frontmatter in ${sourceRelPath}: ${message}`);
  }

  if (parsed === null || parsed === undefined) {
    return { alwaysApply: false, globs: [] };
  }

  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Frontmatter in ${sourceRelPath} must be a YAML mapping`);
  }

  const record = parsed as Record<string, unknown>;

  let alwaysApply = false;
  if (record.alwaysApply !== undefined && record.alwaysApply !== null) {
    if (typeof record.alwaysApply !== "boolean") {
      throw new Error(`Field "alwaysApply" in ${sourceRelPath} must be a boolean`);
    }
    alwaysApply = record.alwaysApply;
  }

  let globs: string[] = [];
  if (record.globs !== undefined && record.globs !== null) {
    if (typeof record.globs === "string") {
      globs = splitGlobs(record.globs);
    } else if (Array.isArray(record.globs)) {
      for (const entry of record.globs) {
        if (typeof entry !== "string") {
          throw new Error(`Field "globs" in ${sourceRelPath} must contain only strings`);
        }
        globs.push(...splitGlobs(entry));
      }
    } else {
      throw new Error(`Field "globs" in ${sourceRelPath} must be a string or string array`);
    }
  }

  let description: string | undefined;
  if (record.description !== undefined && record.description !== null) {
    if (typeof record.description !== "string") {
      throw new Error(`Field "description" in ${sourceRelPath} must be a string`);
    }
    const trimmed = record.description.trim();
    if (trimmed.length > 0) {
      description = trimmed;
    }
  }

  return description !== undefined
    ? { alwaysApply, globs, description }
    : { alwaysApply, globs };
}

export function translateFrontmatter(
  cursor: ParsedCursorFrontmatter,
): AntigravityFrontmatter {
  if (cursor.alwaysApply) {
    return cursor.description !== undefined
      ? { trigger: "always_on", description: cursor.description }
      : { trigger: "always_on" };
  }

  if (cursor.globs.length > 0) {
    const globs = cursor.globs.join(",");
    return cursor.description !== undefined
      ? { trigger: "glob", globs, description: cursor.description }
      : { trigger: "glob", globs };
  }

  if (cursor.description !== undefined) {
    return { trigger: "model_decision", description: cursor.description };
  }

  return { trigger: "manual" };
}

function formatYamlScalar(value: string): string {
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

  return needsQuoting ? JSON.stringify(value) : value;
}

export function serializeFrontmatter(frontmatter: AntigravityFrontmatter): string {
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
}

export function flattenRuleFilename(sourceRelPath: string): string {
  const posix = toPosixPath(sourceRelPath);
  const withoutExt = posix.endsWith(".mdc") ? posix.slice(0, -4) : posix;
  return `${withoutExt.split("/").join("-")}.md`;
}

export function translateRuleContent(rawMdc: string, sourceRelPath: string): string {
  const { rawFrontmatter, body } = splitFrontmatter(rawMdc);
  const parsed = parseCursorFrontmatter(rawFrontmatter, sourceRelPath);
  const frontmatter = translateFrontmatter(parsed);
  const header = serializeFrontmatter(frontmatter);
  const marker = buildGeneratedMarker(sourceRelPath);

  if (body.length === 0) {
    return `${header}\n${marker}\n`;
  }

  return `${header}\n${marker}\n${body}`;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function collectMdcFiles(rootDir: string, currentDir = rootDir): Promise<string[]> {
  if (!(await pathExists(currentDir))) {
    return [];
  }

  const entries = await readdir(currentDir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectMdcFiles(rootDir, fullPath)));
    } else if (entry.isFile() && entry.name.endsWith(".mdc")) {
      files.push(toPosixPath(path.relative(rootDir, fullPath)));
    }
  }

  return files.sort();
}

export async function syncRules(options: SyncRulesOptions): Promise<SyncRulesResult> {
  const { sourceDir, targetDir, check = false, maxBytes = MAX_RULE_BYTES } = options;

  const errors: string[] = [];
  const created: string[] = [];
  const updated: string[] = [];
  const deleted: string[] = [];
  const unchanged: string[] = [];

  const sourceFiles = await collectMdcFiles(sourceDir);

  const targetToSource = new Map<string, string>();
  const expectedFiles = new Map<string, string>();

  for (const relPath of sourceFiles) {
    const targetName = flattenRuleFilename(relPath);
    const existingSource = targetToSource.get(targetName);
    if (existingSource !== undefined) {
      errors.push(
        `Flattened filename collision: "${existingSource}" and "${relPath}" both map to "${targetName}"`,
      );
      continue;
    }
    targetToSource.set(targetName, relPath);

    const sourceFullPath = path.join(sourceDir, ...relPath.split("/"));
    const rawMdc = await readFile(sourceFullPath, "utf8");

    let rendered: string;
    try {
      rendered = translateRuleContent(rawMdc, relPath);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      continue;
    }

    const byteSize = Buffer.byteLength(rendered, "utf8");
    if (byteSize > maxBytes) {
      errors.push(
        `Generated rule "${targetName}" (from "${relPath}") is ${byteSize} bytes, exceeding the ${maxBytes}-byte Antigravity cap`,
      );
      continue;
    }

    expectedFiles.set(targetName, rendered);
  }

  const existingTargetFiles = new Map<string, string>();
  if (await pathExists(targetDir)) {
    const entries = await readdir(targetDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const fullPath = path.join(targetDir, entry.name);
      existingTargetFiles.set(entry.name, await readFile(fullPath, "utf8"));
    }
  }

  for (const [targetName, expectedContent] of expectedFiles) {
    const existingContent = existingTargetFiles.get(targetName);
    if (existingContent === undefined) {
      created.push(targetName);
    } else if (!isGeneratedRuleFile(existingContent)) {
      const sourceRelPath = targetToSource.get(targetName) ?? targetName;
      errors.push(
        `Refusing to overwrite hand-authored rule "${targetName}" (conflicts with generated output from "${sourceRelPath}")`,
      );
    } else if (existingContent !== expectedContent) {
      updated.push(targetName);
    } else {
      unchanged.push(targetName);
    }
  }

  for (const [existingName, existingContent] of existingTargetFiles) {
    if (!expectedFiles.has(existingName) && isGeneratedRuleFile(existingContent)) {
      deleted.push(existingName);
    }
  }

  created.sort();
  updated.sort();
  deleted.sort();
  unchanged.sort();

  if (errors.length > 0) {
    return { ok: false, created: [], updated: [], deleted: [], unchanged: [], errors };
  }

  if (check) {
    const hasDrift = created.length > 0 || updated.length > 0 || deleted.length > 0;
    return { ok: !hasDrift, created, updated, deleted, unchanged, errors };
  }

  if (created.length > 0 || updated.length > 0) {
    await mkdir(targetDir, { recursive: true });
    for (const targetName of [...created, ...updated]) {
      const content = expectedFiles.get(targetName);
      if (content !== undefined) {
        await writeFile(path.join(targetDir, targetName), content, "utf8");
      }
    }
  }

  for (const targetName of deleted) {
    await rm(path.join(targetDir, targetName));
  }

  return { ok: true, created, updated, deleted, unchanged, errors };
}

async function main(): Promise<void> {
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
      console.error("Rules in .agents/rules/ are out of sync with .cursor/rules/:");
      for (const file of result.created) console.error(`  missing:  .agents/rules/${file}`);
      for (const file of result.updated) console.error(`  outdated: .agents/rules/${file}`);
      for (const file of result.deleted) console.error(`  stale:    .agents/rules/${file}`);
      console.error("Run `bun run rules:sync` to update.");
      process.exit(1);
    }
    console.log(
      `All ${result.unchanged.length} Antigravity rule(s) in .agents/rules/ are up to date.`,
    );
    return;
  }

  const parts: string[] = [];
  if (result.created.length > 0) parts.push(`${result.created.length} created`);
  if (result.updated.length > 0) parts.push(`${result.updated.length} updated`);
  if (result.deleted.length > 0) parts.push(`${result.deleted.length} deleted`);
  if (result.unchanged.length > 0) parts.push(`${result.unchanged.length} unchanged`);

  console.log(`Synced .agents/rules/: ${parts.length > 0 ? parts.join(", ") : "no rules found"}.`);
}

if (import.meta.main) {
  await main();
}
