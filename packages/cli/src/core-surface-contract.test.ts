import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const CLI_SRC_DIR = import.meta.dir;
const CORE_ENTRY_PATH = path.resolve(CLI_SRC_DIR, "../../core/src/index.ts");

const TEST_FILE_PATTERN = /\.test\.tsx?$/u;
const SOURCE_FILE_PATTERN = /\.tsx?$/u;
const INLINE_TYPE_PREFIX_PATTERN = /^type\s+/u;
const ALIAS_SPLIT_PATTERN = /\s+as\s+/u;

const stripComments = (source: string): string => {
  const commentOrStringPattern =
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu;

  return source.replace(commentOrStringPattern, (match) =>
    match.startsWith("//") || match.startsWith("/*") ? " " : match
  );
};

interface SymbolSurface {
  runtime: Set<string>;
  types: Set<string>;
}

interface ExportSurface extends SymbolSurface {
  wildcardExports: string[];
}

interface ImportSurface extends SymbolSurface {
  namespaceImports: string[];
}

const parseNamedSpecifiers = (
  body: string,
  isTypeOnlyBlock: boolean,
  aliasSide: "exported" | "imported",
  surface: SymbolSurface
): void => {
  for (const rawItem of body.split(",")) {
    const trimmed = rawItem.trim();

    if (trimmed.length === 0) {
      continue;
    }

    const isInlineType = INLINE_TYPE_PREFIX_PATTERN.test(trimmed);
    const withoutType = trimmed.replace(INLINE_TYPE_PREFIX_PATTERN, "").trim();
    const parts = withoutType.split(ALIAS_SPLIT_PATTERN);

    const rawName =
      aliasSide === "exported" ? (parts[1] ?? parts[0]) : parts[0];

    const symbolName = (rawName ?? "").trim();

    if (symbolName.length === 0) {
      continue;
    }

    if (isTypeOnlyBlock || isInlineType) {
      surface.types.add(symbolName);
    } else {
      surface.runtime.add(symbolName);
    }
  }
};

const parseCoreEntryExports = (source: string): ExportSurface => {
  const cleaned = stripComments(source);

  const surface: ExportSurface = {
    runtime: new Set<string>(),
    types: new Set<string>(),
    wildcardExports: [],
  };

  const wildcardPattern =
    /\bexport\s+(?:type\s+)?\*\s*(?:as\s+\w+\s+)?from\s+["'][^"']+["']/gu;

  for (const match of cleaned.matchAll(wildcardPattern)) {
    surface.wildcardExports.push(match[0]);
  }

  const reExportBlockPattern =
    /\bexport\s+(?<typeKeyword>type\s+)?\{(?<body>[^}]*)\}(?:\s*from\s*["'][^"']+["'])?/gu;

  for (const match of cleaned.matchAll(reExportBlockPattern)) {
    const isTypeOnlyBlock = match.groups?.typeKeyword !== undefined;
    const body = match.groups?.body ?? "";
    parseNamedSpecifiers(body, isTypeOnlyBlock, "exported", surface);
  }

  const runtimeDeclPattern =
    /\bexport\s+(?:declare\s+)?(?:const\s+enum|const|let|var|(?:async\s+)?function|(?:abstract\s+)?class|enum)\s+(?<name>[A-Za-z_$][\w$]*)/gu;

  for (const match of cleaned.matchAll(runtimeDeclPattern)) {
    const name = match.groups?.name;

    if (name !== undefined) {
      surface.runtime.add(name);
    }
  }

  const typeDeclPattern =
    /\bexport\s+(?:declare\s+)?(?:type|interface)\s+(?<name>[A-Za-z_$][\w$]*)/gu;

  for (const match of cleaned.matchAll(typeDeclPattern)) {
    const name = match.groups?.name;

    if (name !== undefined) {
      surface.types.add(name);
    }
  }

  const defaultExportPattern = /\bexport\s+default\b/u;

  if (defaultExportPattern.test(cleaned)) {
    surface.runtime.add("default");
  }

  return surface;
};

const parseCoreImportsFromSource = (
  source: string,
  fileLabel: string,
  imports: ImportSurface
): void => {
  const cleaned = stripComments(source);

  const namespacePattern =
    /\bimport\s+(?:type\s+)?\*\s+as\s+[A-Za-z_$][\w$]*\s+from\s+["']@hopper\/core["']/gu;

  for (const match of cleaned.matchAll(namespacePattern)) {
    imports.namespaceImports.push(`${fileLabel}: ${match[0]}`);
  }

  const namedImportPattern =
    /\bimport\s+(?<typeKeyword>type\s+)?\{(?<body>[^}]*)\}\s+from\s+["']@hopper\/core["']/gu;

  for (const match of cleaned.matchAll(namedImportPattern)) {
    const isTypeOnlyBlock = match.groups?.typeKeyword !== undefined;
    const body = match.groups?.body ?? "";
    parseNamedSpecifiers(body, isTypeOnlyBlock, "imported", imports);
  }
};

const collectCliProductionFiles = (dir: string): string[] => {
  const files: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      if (entry.name === "testing") {
        continue;
      }

      files.push(...collectCliProductionFiles(fullPath));
      continue;
    }

    if (
      SOURCE_FILE_PATTERN.test(entry.name) &&
      !TEST_FILE_PATTERN.test(entry.name)
    ) {
      files.push(fullPath);
    }
  }

  return files.toSorted();
};

describe("@hopper/core surface contract", () => {
  test("exports only runtime values and types imported by non-test @hopper/cli production code", () => {
    const coreEntrySource = readFileSync(CORE_ENTRY_PATH, "utf-8");
    const exportsSurface = parseCoreEntryExports(coreEntrySource);

    expect(exportsSurface.wildcardExports).toEqual([]);

    const productionFiles = collectCliProductionFiles(CLI_SRC_DIR);
    expect(productionFiles.length).toBeGreaterThan(0);

    const cliImports: ImportSurface = {
      runtime: new Set<string>(),
      types: new Set<string>(),
      namespaceImports: [],
    };

    for (const filePath of productionFiles) {
      const source = readFileSync(filePath, "utf-8");
      const relativeLabel = path.relative(CLI_SRC_DIR, filePath);
      parseCoreImportsFromSource(source, relativeLabel, cliImports);
    }

    expect(cliImports.namespaceImports).toEqual([]);

    const unusedRuntimeExports = [...exportsSurface.runtime]
      .filter((name) => !cliImports.runtime.has(name))
      .toSorted();

    const unusedTypeExports = [...exportsSurface.types]
      .filter((name) => !cliImports.types.has(name))
      .toSorted();

    expect(unusedRuntimeExports).toEqual([]);
    expect(unusedTypeExports).toEqual([]);
  });
});
