import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildExpectedReferenceSurface,
  REFERENCE_H2_ALLOWLIST,
  validateReferenceCoverage,
} from "./coverage.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const SCHEMA_PATH = path.join(REPO_ROOT, "schemas/hopper.v1.schema.json");

const REAL_REFERENCE_DIR = path.join(
  REPO_ROOT,
  "apps/web/content/docs/reference"
);

const buildMinimalMdxForAnchors = (
  sectionHeading: string,
  anchors: readonly string[]
): string => {
  const lines = ["---", "title: Test", "---", "", `## ${sectionHeading}`, ""];

  for (const anchor of anchors) {
    lines.push(`### \`${anchor}\` [#${anchor}]`, "", "Body.", "");
  }

  return lines.join("\n");
};

const writeCompleteSyntheticReferenceDir = (
  referenceDir: string,
  surface: ReadonlyMap<string, readonly string[]>
): void => {
  for (const [pageRelPath, anchors] of surface.entries()) {
    const fullPath = path.join(referenceDir, `${pageRelPath}.mdx`);
    mkdirSync(path.dirname(fullPath), { recursive: true });
    writeFileSync(
      fullPath,
      buildMinimalMdxForAnchors("Properties", anchors),
      "utf-8"
    );
  }
};

describe("Bidirectional Reference Coverage validator", () => {
  test("derives expected Reference entries from live Bunli commands, JSON Schema, and docs-surface registry", () => {
    const surface = buildExpectedReferenceSurface({ schemaPath: SCHEMA_PATH });

    expect(surface.get("cli/overview")).toEqual([
      "--help",
      "--version",
      "--format",
    ]);
    expect(surface.get("cli/setup")).toEqual([
      "--status",
      "--reset",
      "--github-token-stdin",
      "--no-browser",
    ]);
    expect(surface.get("cli/runs")).toEqual([
      "--all",
      "--repo",
      "--status",
      "--issue",
      "--pipeline",
      "--flow",
      "--trigger",
      "--limit",
      "runs-show",
      "runs-delete",
      "runs-delete-flow",
      "runs-delete-yes",
    ]);

    expect(surface.get("config/hopper-json")).toEqual([
      "schema",
      "version",
      "defaultpipeline",
      "workspace",
      "flow",
      "pipelines",
    ]);

    expect(surface.get("config/pipelines-and-steps")).toContain(
      "addtocontext-response"
    );

    const outcomeAnchors = [...(surface.get("config/outcome-handlers") ?? [])];

    outcomeAnchors.sort();

    expect(outcomeAnchors).toEqual([
      "handler-command",
      "handler-continue",
      "handler-jump",
      "handler-prompt",
      "handler-retry",
      "handler-stop",
      "handler-then",
    ]);
    expect(surface.get("environment-and-paths")).toHaveLength(12);
    expect(surface.get("templates-and-xml")).toHaveLength(7);

    // Internal flags and env vars are excluded from the expected public surface
    for (const anchors of surface.values()) {
      expect(anchors).not.toContain("--image-mode");
      expect(anchors).not.toContain("--llms");
      expect(anchors).not.toContain("--llms-full");
      expect(anchors).not.toContain("hopper-internal-update-check");
    }
  });

  test("passes with zero issues when all Reference pages match the expected surface 1-to-1", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hopper-coverage-ok-"));

    try {
      const surface = buildExpectedReferenceSurface({
        schemaPath: SCHEMA_PATH,
      });

      writeCompleteSyntheticReferenceDir(tmpDir, surface);

      const issues = validateReferenceCoverage({
        referenceDir: tmpDir,
        schemaPath: SCHEMA_PATH,
      });

      expect(issues).toEqual([]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("flags missing entries, extra entries, duplicate entries, malformed H3 headings, and disallowed H2 headings", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hopper-coverage-bad-"));

    try {
      const surface = buildExpectedReferenceSurface({
        schemaPath: SCHEMA_PATH,
      });

      writeCompleteSyntheticReferenceDir(tmpDir, surface);

      // Mutate cli/uninstall.mdx to introduce missing, extra, duplicate, malformed H3, and disallowed H2
      writeFileSync(
        path.join(tmpDir, "cli/uninstall.mdx"),
        [
          "---",
          "title: hopper uninstall",
          "---",
          "",
          "## Flags",
          "",
          "### `--purge` [#--purge]",
          "",
          "### `--purge` [#--purge]",
          "",
          "### `--phantom` [#--phantom]",
          "",
          "### Missing anchor heading",
          "",
          "## Random Unapproved Section",
          "",
        ].join("\n"),
        "utf-8"
      );

      const issues = validateReferenceCoverage({
        referenceDir: tmpDir,
        schemaPath: SCHEMA_PATH,
      });

      const kinds = new Set(issues.map((issue) => issue.kind));

      expect(kinds.has("missing-entry")).toBe(true);
      expect(kinds.has("extra-entry")).toBe(true);
      expect(kinds.has("duplicate-entry")).toBe(true);
      expect(kinds.has("malformed-h3")).toBe(true);
      expect(kinds.has("disallowed-h2")).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("flags missing Reference pages and unexpected extra Reference pages", () => {
    const tmpDir = mkdtempSync(
      path.join(os.tmpdir(), "hopper-coverage-pages-")
    );

    try {
      const surface = buildExpectedReferenceSurface({
        schemaPath: SCHEMA_PATH,
      });

      writeCompleteSyntheticReferenceDir(tmpDir, surface);

      rmSync(path.join(tmpDir, "cli/upgrade.mdx"));

      writeFileSync(
        path.join(tmpDir, "cli/phantom.mdx"),
        buildMinimalMdxForAnchors("Flags", ["--phantom"]),
        "utf-8"
      );

      const issues = validateReferenceCoverage({
        referenceDir: tmpDir,
        schemaPath: SCHEMA_PATH,
      });

      const kinds = new Set(issues.map((issue) => issue.kind));

      expect(kinds.has("missing-page")).toBe(true);
      expect(kinds.has("extra-page")).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("validates all CLI, Config, Environment, and Templates Reference pages in apps/web/content/docs/reference", () => {
    const issues = validateReferenceCoverage({
      referenceDir: REAL_REFERENCE_DIR,
      schemaPath: SCHEMA_PATH,
    });

    expect(issues).toEqual([]);
    expect(REFERENCE_H2_ALLOWLIST.has("Runtime behavior")).toBe(true);
  });
});
