import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  getAllPublicEnvVarNames,
  getAllPublicXmlTagNames,
  INTERNAL_CLI_FLAGS,
  INTERNAL_ENV_VARS,
  PUBLIC_ENV_VARS,
  PUBLIC_TEMPLATE_VARS,
  PUBLIC_XML_TAGS,
} from "./docs-surface.ts";

const CORE_SRC_DIR = import.meta.dir;
const REPO_ROOT = path.resolve(CORE_SRC_DIR, "../../..");
const INSTALL_SCRIPT_PATH = path.join(REPO_ROOT, "install.sh");
const CORE_ENTRY_PATH = path.join(CORE_SRC_DIR, "index.ts");

const TEST_FILE_PATTERN = /\.test\.tsx?$/u;
const SOURCE_FILE_PATTERN = /\.tsx?$/u;

const NON_HOPPER_ENV_CONSTANTS = new Set([
  "HOPPER_CLI_NAME",
  "HOPPER_CONFIG_FILENAME",
  "HOPPER_CONFIG_SCHEMA_FILENAME",
  "HOPPER_CONFIG_VERSION",
  "HOPPER_GITHUB_REPO",
  "HOPPER_RELEASES_BASE_URL",
  "HOPPER_STEP_SUMMARIZATION_PROMPT",
  "HOPPER_USER_AGENT",
]);

const STANDARD_POSIX_ENV_VARS = new Set([
  "HOME",
  "IFS",
  "PATH",
  "SHELL",
  "TERM",
  "TMPDIR",
]);

const stripComments = (source: string): string => {
  const commentOrStringPattern =
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu;

  return source.replace(commentOrStringPattern, (match) =>
    match.startsWith("//") || match.startsWith("/*") ? " " : match
  );
};

const collectCoreProductionFiles = (dir: string): string[] => {
  const files: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      if (entry.name === "testing") {
        continue;
      }

      files.push(...collectCoreProductionFiles(fullPath));
      continue;
    }

    if (
      SOURCE_FILE_PATTERN.test(entry.name) &&
      !TEST_FILE_PATTERN.test(entry.name) &&
      entry.name !== "docs-surface.ts"
    ) {
      files.push(fullPath);
    }
  }

  return files.toSorted();
};

const extractEnvVarsFromCoreSource = (source: string): Set<string> => {
  const cleaned = stripComments(source);
  const found = new Set<string>();

  const directPropertyPattern =
    /\b(?:process\.)?env\.(?<name>[A-Z][A-Z0-9_]*)\b/gu;

  for (const match of cleaned.matchAll(directPropertyPattern)) {
    const name = match.groups?.name;

    if (name !== undefined && !STANDARD_POSIX_ENV_VARS.has(name)) {
      found.add(name);
    }
  }

  const bracketAccessPattern =
    /\b(?:process\.)?env\[["'](?<name>[A-Z][A-Z0-9_]*)["']\]/gu;

  for (const match of cleaned.matchAll(bracketAccessPattern)) {
    const name = match.groups?.name;

    if (name !== undefined && !STANDARD_POSIX_ENV_VARS.has(name)) {
      found.add(name);
    }
  }

  const quotedEnvLiteralPattern =
    /["'](?<name>(?:HOPPER|XDG)_[A-Z0-9_]+|GH_TOKEN|GITHUB_TOKEN|NO_COLOR|CI|CONTINUOUS_INTEGRATION|GITHUB_ACTIONS|GITLAB_CI|CIRCLECI|TRAVIS)["']/gu;

  for (const match of cleaned.matchAll(quotedEnvLiteralPattern)) {
    const name = match.groups?.name;

    if (name !== undefined && !NON_HOPPER_ENV_CONSTANTS.has(name)) {
      found.add(name);
    }
  }

  return found;
};

const extractEnvVarsFromInstallScript = (script: string): Set<string> => {
  const found = new Set<string>();
  const pattern = /\$\{?(?<name>HOPPER_[A-Z0-9_]+)\b/gu;

  for (const match of script.matchAll(pattern)) {
    const name = match.groups?.name;

    if (name !== undefined) {
      found.add(name);
    }
  }

  return found;
};

const extractHopperXmlTagsFromCoreSource = (source: string): Set<string> => {
  const cleaned = stripComments(source);
  const found = new Set<string>();

  const openTagPattern = /<(?<tag>hopper-[a-z-]+|step-context)(?:[\s>/])/gu;

  for (const match of cleaned.matchAll(openTagPattern)) {
    const tag = match.groups?.tag;

    if (tag !== undefined) {
      found.add(tag);
    }
  }

  const xmlHelperArgPattern =
    /formatIssueXmlElement\(\s*["'](?<tag>hopper-[a-z-]+)["']/gu;

  for (const match of cleaned.matchAll(xmlHelperArgPattern)) {
    const tag = match.groups?.tag;

    if (tag !== undefined) {
      found.add(tag);
    }
  }

  return found;
};

describe("@hopper/core docs-surface registry", () => {
  test("is internal and not re-exported from packages/core/src/index.ts", () => {
    const entrySource = readFileSync(CORE_ENTRY_PATH, "utf-8");

    expect(entrySource).not.toContain("docs-surface");
    expect(entrySource).not.toContain("PUBLIC_ENV_VARS");
    expect(entrySource).not.toContain("PUBLIC_XML_TAGS");
  });

  test("registers every public environment variable found in @hopper/core and install.sh without overlapping internal exclusions", () => {
    const publicEnvVars = getAllPublicEnvVarNames();
    const internalEnvVars = new Set<string>(INTERNAL_ENV_VARS);

    for (const internalName of internalEnvVars) {
      expect(publicEnvVars.has(internalName)).toBe(false);
    }

    const discovered = new Set<string>();

    for (const filePath of collectCoreProductionFiles(CORE_SRC_DIR)) {
      const source = readFileSync(filePath, "utf-8");

      for (const name of extractEnvVarsFromCoreSource(source)) {
        discovered.add(name);
      }
    }

    const installScript = readFileSync(INSTALL_SCRIPT_PATH, "utf-8");

    for (const name of extractEnvVarsFromInstallScript(installScript)) {
      discovered.add(name);
    }

    const unregistered = [...discovered]
      .filter((name) => !publicEnvVars.has(name) && !internalEnvVars.has(name))
      .toSorted();

    expect(unregistered).toEqual([]);

    const stalePublic = [...publicEnvVars]
      .filter((name) => !discovered.has(name))
      .toSorted();

    expect(stalePublic).toEqual([]);

    const staleInternal = [...internalEnvVars]
      .filter((name) => !discovered.has(name))
      .toSorted();

    expect(staleInternal).toEqual([]);
  });

  test("registers every injected <hopper-*> XML tag and <step-context> emitted by @hopper/core", () => {
    const registeredTags = getAllPublicXmlTagNames();
    const discovered = new Set<string>();

    for (const filePath of collectCoreProductionFiles(CORE_SRC_DIR)) {
      const source = readFileSync(filePath, "utf-8");

      for (const tag of extractHopperXmlTagsFromCoreSource(source)) {
        discovered.add(tag);
      }
    }

    const unregistered = [...discovered]
      .filter((tag) => !registeredTags.has(tag))
      .toSorted();

    expect(unregistered).toEqual([]);

    const staleRegistered = [...registeredTags]
      .filter((tag) => !discovered.has(tag))
      .toSorted();

    expect(staleRegistered).toEqual([]);
  });

  test("maintains unique anchors across env vars, template vars, XML tags, and internal CLI flags", () => {
    const dedicatedEnvAnchors = PUBLIC_ENV_VARS.filter(
      (entry) => entry.hasDedicatedHeading
    ).map((entry) => entry.anchor);

    expect(new Set(dedicatedEnvAnchors).size).toBe(dedicatedEnvAnchors.length);
    expect(dedicatedEnvAnchors).toHaveLength(12);

    const templateAndXmlAnchors = [
      ...PUBLIC_TEMPLATE_VARS.map((entry) => entry.anchor),
      ...PUBLIC_XML_TAGS.map((entry) => entry.anchor),
    ];

    expect(new Set(templateAndXmlAnchors).size).toBe(
      templateAndXmlAnchors.length
    );
    expect(templateAndXmlAnchors).toHaveLength(7);

    expect(INTERNAL_CLI_FLAGS).toEqual(["image-mode", "llms", "llms-full"]);
  });
});
