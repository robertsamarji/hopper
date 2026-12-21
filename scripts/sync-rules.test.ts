import { afterEach, describe, expect, it } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  flattenRuleFilename,
  isGeneratedRuleFile,
  MAX_RULE_BYTES,
  splitFrontmatter,
  splitGlobs,
  syncRules,
  translateRuleContent,
} from "./sync-rules.ts";

const tempDirs: string[] = [];

const makeWorkspace = async (): Promise<{
  root: string;
  sourceDir: string;
  targetDir: string;
}> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hopper-sync-rules-"));
  tempDirs.push(root);
  const sourceDir = path.join(root, ".cursor", "rules");
  const targetDir = path.join(root, ".agents", "rules");
  await mkdir(sourceDir, { recursive: true });

  return { root, sourceDir, targetDir };
};

const writeText = async (filePath: string, content: string): Promise<void> => {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf-8");
};

afterEach(async () => {
  const dirsToRemove = tempDirs.splice(0);

  await Promise.all(
    dirsToRemove.map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    })
  );
});

describe("translateRuleContent", () => {
  it("translates alwaysApply: true to trigger: always_on, keeps description, and drops globs", () => {
    const mdc = [
      "---",
      "description: Core repo conventions",
      "globs: **/*.ts",
      "alwaysApply: true",
      "---",
      "# Core rules",
      "",
      "Always follow these.",
      "",
    ].join("\n");

    const output = translateRuleContent(mdc, "core.mdc");
    const { rawFrontmatter, body } = splitFrontmatter(output);

    expect(Bun.YAML.parse(rawFrontmatter ?? "")).toEqual({
      trigger: "always_on",
      description: "Core repo conventions",
    });
    expect(isGeneratedRuleFile(output)).toBe(true);
    expect(body).toContain("# Core rules\n\nAlways follow these.\n");
  });

  it("translates unquoted Cursor globs starting with * and preserves description", () => {
    const mdc = [
      "---",
      "description: TypeScript optional vs null conventions — when to use T | null.",
      "globs: **/*.tsx,**/*.ts",
      "alwaysApply: false",
      "---",
      "# Optional typing",
    ].join("\n");

    const output = translateRuleContent(mdc, "typescript.mdc");
    const { rawFrontmatter } = splitFrontmatter(output);

    expect(Bun.YAML.parse(rawFrontmatter ?? "")).toEqual({
      trigger: "glob",
      globs: "**/*.tsx,**/*.ts",
      description:
        "TypeScript optional vs null conventions — when to use T | null.",
    });
  });

  it("supports YAML array globs (including unquoted block items) and brace expansions", () => {
    const mdc = [
      "---",
      "globs:",
      "  - **/*.{ts,tsx}",
      "  - packages/cli/**/*.ts",
      "---",
      "Body text",
    ].join("\n");

    const output = translateRuleContent(mdc, "frontend/react.mdc");
    const { rawFrontmatter } = splitFrontmatter(output);

    expect(Bun.YAML.parse(rawFrontmatter ?? "")).toEqual({
      trigger: "glob",
      globs: "**/*.{ts,tsx},packages/cli/**/*.ts",
    });
  });

  it("translates description-only rules to trigger: model_decision and quotes YAML-special descriptions", () => {
    const mdc = [
      "---",
      'description: "Database rules: migrations and schema changes"',
      "alwaysApply: false",
      "---",
      "# DB rules",
    ].join("\n");

    const output = translateRuleContent(mdc, "db.mdc");
    const { rawFrontmatter } = splitFrontmatter(output);

    expect(Bun.YAML.parse(rawFrontmatter ?? "")).toEqual({
      trigger: "model_decision",
      description: "Database rules: migrations and schema changes",
    });
  });

  it("maps bare or frontmatter-less rules to trigger: manual", () => {
    const bare = "---\nalwaysApply: false\n---\nManual rule body\n";
    const noFrontmatter = "# Just markdown\n";

    for (const input of [bare, noFrontmatter]) {
      const output = translateRuleContent(input, "manual.mdc");
      const { rawFrontmatter } = splitFrontmatter(output);
      expect(Bun.YAML.parse(rawFrontmatter ?? "")).toEqual({
        trigger: "manual",
      });
    }
  });
});

describe("helpers", () => {
  it("flattens nested .mdc paths with hyphens", () => {
    expect(flattenRuleFilename("typescript.mdc")).toBe("typescript.md");
    expect(flattenRuleFilename("frontend/react.mdc")).toBe("frontend-react.md");
    expect(flattenRuleFilename("a/b/c.mdc")).toBe("a-b-c.md");
  });

  it("splits comma-separated globs without breaking brace expansions", () => {
    expect(splitGlobs("**/*.{ts,tsx}, packages/*/src/*.ts , ")).toEqual([
      "**/*.{ts,tsx}",
      "packages/*/src/*.ts",
    ]);
  });
});

describe("syncRules", () => {
  it("flattens nested rules, preserves hand-authored rules, and prunes stale generated rules", async () => {
    const { sourceDir, targetDir } = await makeWorkspace();

    await writeText(
      path.join(sourceDir, "frontend", "react.mdc"),
      "---\nglobs: **/*.tsx\n---\n# React\n"
    );
    await writeText(
      path.join(sourceDir, "old.mdc"),
      "---\nalwaysApply: true\n---\n# Old\n"
    );
    await writeText(
      path.join(targetDir, "hand-authored.md"),
      "---\ntrigger: always_on\n---\n# Hand-authored rule\n"
    );

    const first = await syncRules({ sourceDir, targetDir });
    expect(first.ok).toBe(true);
    expect(first.created).toEqual(["frontend-react.md", "old.md"]);
    expect(first.deleted).toEqual([]);

    // Remove old.mdc and verify stale pruning leaves hand-authored.md intact
    await rm(path.join(sourceDir, "old.mdc"));

    const checkAfterDelete = await syncRules({
      sourceDir,
      targetDir,
      check: true,
    });

    expect(checkAfterDelete.ok).toBe(false);
    expect(checkAfterDelete.deleted).toEqual(["old.md"]);

    const second = await syncRules({ sourceDir, targetDir });
    expect(second.ok).toBe(true);
    expect(second.deleted).toEqual(["old.md"]);
    expect(second.unchanged).toEqual(["frontend-react.md"]);

    const files = await readdir(targetDir);
    files.sort();
    expect(files).toEqual(["frontend-react.md", "hand-authored.md"]);

    const handAuthored = await readFile(
      path.join(targetDir, "hand-authored.md"),
      "utf-8"
    );

    expect(handAuthored).toBe(
      "---\ntrigger: always_on\n---\n# Hand-authored rule\n"
    );

    const cleanCheck = await syncRules({ sourceDir, targetDir, check: true });
    expect(cleanCheck.ok).toBe(true);
  });

  it("fails without writing when two nested rules flatten to the same filename", async () => {
    const { sourceDir, targetDir } = await makeWorkspace();

    await writeText(
      path.join(sourceDir, "frontend", "react.mdc"),
      "---\nalwaysApply: true\n---\n# Nested\n"
    );
    await writeText(
      path.join(sourceDir, "frontend-react.mdc"),
      "---\nalwaysApply: true\n---\n# Flat\n"
    );

    const result = await syncRules({ sourceDir, targetDir });
    expect(result.ok).toBe(false);
    expect(result.errors.some((err) => err.includes("collision"))).toBe(true);
  });

  it("fails without overwriting when a generated filename conflicts with a hand-authored rule", async () => {
    const { sourceDir, targetDir } = await makeWorkspace();

    await writeText(
      path.join(sourceDir, "typescript.mdc"),
      "---\nglobs: **/*.ts\n---\n# Generated\n"
    );
    await writeText(
      path.join(targetDir, "typescript.md"),
      "---\ntrigger: always_on\n---\n# Hand-authored\n"
    );

    const result = await syncRules({ sourceDir, targetDir });
    expect(result.ok).toBe(false);
    expect(result.errors.some((err) => err.includes("hand-authored"))).toBe(
      true
    );

    const unchanged = await readFile(
      path.join(targetDir, "typescript.md"),
      "utf-8"
    );

    expect(unchanged).toBe("---\ntrigger: always_on\n---\n# Hand-authored\n");
  });

  it("fails without writing any files when a generated rule exceeds the 24,000-byte cap", async () => {
    const { sourceDir, targetDir } = await makeWorkspace();

    await writeText(
      path.join(sourceDir, "small.mdc"),
      "---\nalwaysApply: true\n---\n# Small\n"
    );
    await writeText(
      path.join(sourceDir, "huge.mdc"),
      `---\nalwaysApply: true\n---\n${"é".repeat(12_100)}\n`
    );

    const result = await syncRules({ sourceDir, targetDir });
    expect(result.ok).toBe(false);
    expect(
      result.errors.some((err) => err.includes(`${MAX_RULE_BYTES}-byte`))
    ).toBe(true);

    // Atomic preflight: small.md was not written either
    let exists = true;

    try {
      await readdir(targetDir);
    } catch {
      exists = false;
    }

    expect(exists).toBe(false);
  });
});
