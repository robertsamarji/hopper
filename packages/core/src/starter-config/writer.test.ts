import { afterEach, describe, expect, it } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { buildStarterConfig } from "./builder.ts";
import {
  inspectStarterConfigWriteTargets,
  writeStarterConfigFiles,
} from "./writer.ts";

const tempDirs: string[] = [];

const createTempProjectDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hopper-starter-writer-"));
  tempDirs.push(dir);

  return dir;
};

const pathExists = async (filePath: string): Promise<boolean> => {
  try {
    await lstat(filePath);

    return true;
  } catch {
    return false;
  }
};

const createTestManifest = () =>
  buildStarterConfig({
    primaryModel: "gemini-3-pro",
    summarizerModel: "gemini-3-flash",
    scripts: {
      check: "bun run check",
      typecheck: "bun run typecheck",
      test: "bun run test",
    },
  }).manifest;

afterEach(async () => {
  const dirsToRemove = tempDirs.splice(0);
  await Promise.all(
    dirsToRemove.map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    })
  );
});

describe("writeStarterConfigFiles", () => {
  it("writes all 9 managed files into a fresh project directory without leaving temp files", async () => {
    const projectRoot = await createTempProjectDir();
    const manifest = createTestManifest();

    const result = await writeStarterConfigFiles(projectRoot, manifest);

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    expect(result.written).toHaveLength(9);
    expect(result.written.every((entry) => entry.action === "create")).toBe(
      true
    );

    const writtenContents = await Promise.all(
      manifest.map(async (entry) => ({
        expected: entry.content,
        actual: await readFile(
          path.join(projectRoot, entry.relativePath),
          "utf-8"
        ),
      }))
    );

    for (const item of writtenContents) {
      expect(item.actual).toBe(item.expected);
    }

    const rootEntries = await readdir(projectRoot);

    const promptEntries = await readdir(
      path.join(projectRoot, ".hopper", "prompts")
    );

    expect(rootEntries.some((name) => name.endsWith(".tmp"))).toBe(false);
    expect(promptEntries.some((name) => name.endsWith(".tmp"))).toBe(false);
  });

  it("refuses to write any bytes when managed files already exist without --force", async () => {
    const projectRoot = await createTempProjectDir();
    const manifest = createTestManifest();

    await mkdir(path.join(projectRoot, ".hopper", "prompts"), {
      recursive: true,
    });
    await writeFile(
      path.join(projectRoot, "hopper.json"),
      '{"existing":true}\n',
      "utf-8"
    );
    await writeFile(
      path.join(projectRoot, ".hopper", "prompts", "implement.md"),
      "# Existing implement prompt\n",
      "utf-8"
    );

    const result = await writeStarterConfigFiles(projectRoot, manifest, {
      force: false,
    });

    expect(result.ok).toBe(false);

    if (result.ok) {
      return;
    }

    expect(result.reason).toBe("conflicts");

    if (result.reason !== "conflicts") {
      return;
    }

    expect(result.conflicts).toEqual([
      ".hopper/prompts/implement.md",
      "hopper.json",
    ]);
    expect(result.hint).toBe(
      "Re-run with --force to overwrite existing Starter Config files."
    );

    expect(
      await pathExists(path.join(projectRoot, ".hopper", "prompts", "ship.md"))
    ).toBe(false);
    expect(await readFile(path.join(projectRoot, "hopper.json"), "utf-8")).toBe(
      '{"existing":true}\n'
    );
  });

  it("overwrites managed files with --force while preserving unrelated files in .hopper/", async () => {
    const projectRoot = await createTempProjectDir();
    const manifest = createTestManifest();

    await mkdir(path.join(projectRoot, ".hopper", "prompts"), {
      recursive: true,
    });
    await writeFile(
      path.join(projectRoot, "hopper.json"),
      '{"old":true}\n',
      "utf-8"
    );
    await writeFile(
      path.join(projectRoot, ".hopper", "notes.txt"),
      "keep me\n",
      "utf-8"
    );
    await writeFile(
      path.join(projectRoot, ".hopper", "prompts", "custom.md"),
      "# Custom prompt\n",
      "utf-8"
    );

    const result = await writeStarterConfigFiles(projectRoot, manifest, {
      force: true,
    });

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    const configEntry = result.written.find(
      (entry) => entry.relativePath === "hopper.json"
    );

    expect(configEntry?.action).toBe("overwrite");

    expect(
      await readFile(path.join(projectRoot, ".hopper", "notes.txt"), "utf-8")
    ).toBe("keep me\n");
    expect(
      await readFile(
        path.join(projectRoot, ".hopper", "prompts", "custom.md"),
        "utf-8"
      )
    ).toBe("# Custom prompt\n");
  });

  it("refuses directory and symlink targets (valid and dangling) even with --force", async () => {
    const manifest = createTestManifest();

    const dirTargetProject = await createTempProjectDir();
    await mkdir(path.join(dirTargetProject, "hopper.json"));

    const dirResults = await Promise.all(
      [false, true].map(
        async (force) =>
          await writeStarterConfigFiles(dirTargetProject, manifest, { force })
      )
    );

    for (const result of dirResults) {
      expect(result.ok).toBe(false);

      if (!result.ok) {
        expect(result.reason).toBe("unsafe-targets");
      }
    }

    const validSymlinkProject = await createTempProjectDir();
    await mkdir(path.join(validSymlinkProject, ".hopper", "prompts"), {
      recursive: true,
    });
    const realTarget = path.join(validSymlinkProject, "other.md");
    await writeFile(realTarget, "real\n", "utf-8");
    await symlink(
      realTarget,
      path.join(validSymlinkProject, ".hopper", "prompts", "implement.md")
    );

    const validSymlinkResults = await Promise.all(
      [false, true].map(
        async (force) =>
          await writeStarterConfigFiles(validSymlinkProject, manifest, {
            force,
          })
      )
    );

    for (const result of validSymlinkResults) {
      expect(result.ok).toBe(false);

      if (!result.ok) {
        expect(result.reason).toBe("unsafe-targets");
      }
    }

    const danglingSymlinkProject = await createTempProjectDir();
    await symlink(
      path.join(danglingSymlinkProject, "does-not-exist.json"),
      path.join(danglingSymlinkProject, "hopper.json")
    );

    const danglingResults = await Promise.all(
      [false, true].map(
        async (force) =>
          await writeStarterConfigFiles(danglingSymlinkProject, manifest, {
            force,
          })
      )
    );

    for (const result of danglingResults) {
      expect(result.ok).toBe(false);

      if (!result.ok) {
        expect(result.reason).toBe("unsafe-targets");
      }
    }
  });

  it("refuses non-directory or escaping symlink parent directories", async () => {
    const manifest = createTestManifest();

    const fileParentProject = await createTempProjectDir();
    await writeFile(path.join(fileParentProject, ".hopper"), "file\n", "utf-8");

    const fileParentResult = await inspectStarterConfigWriteTargets(
      fileParentProject,
      manifest
    );

    expect(fileParentResult.ok).toBe(false);

    if (!fileParentResult.ok) {
      expect(fileParentResult.reason).toBe("unsafe-parent");
    }

    const escapingParentProject = await createTempProjectDir();
    const outsideDir = await createTempProjectDir();
    await mkdir(path.join(escapingParentProject, ".hopper"));
    await symlink(
      outsideDir,
      path.join(escapingParentProject, ".hopper", "prompts")
    );

    const escapingResult = await inspectStarterConfigWriteTargets(
      escapingParentProject,
      manifest
    );

    expect(escapingResult.ok).toBe(false);

    if (!escapingResult.ok) {
      expect(escapingResult.reason).toBe("unsafe-parent");
    }

    const escapingHopperProject = await createTempProjectDir();
    await symlink(outsideDir, path.join(escapingHopperProject, ".hopper"));

    const escapingHopperResult = await inspectStarterConfigWriteTargets(
      escapingHopperProject,
      manifest
    );

    expect(escapingHopperResult.ok).toBe(false);

    if (!escapingHopperResult.ok) {
      expect(escapingHopperResult.reason).toBe("unsafe-parent");
    }
  });

  it("stages every file to a unique sibling .hopper-init-<pid>-<id>.tmp file before renaming", async () => {
    const projectRoot = await createTempProjectDir();
    const manifest = createTestManifest();
    const stagedPaths: string[] = [];
    let counter = 0;

    const result = await writeStarterConfigFiles(projectRoot, manifest, {
      tempId: () => {
        counter += 1;

        return `id-${counter}`;
      },
      fs: {
        writeFileExclusive: async (filePath, content) => {
          stagedPaths.push(path.basename(filePath));
          await writeFile(filePath, content, { flag: "wx", encoding: "utf-8" });
        },
      },
    });

    expect(result.ok).toBe(true);
    expect(stagedPaths).toHaveLength(9);
    expect(
      stagedPaths.every((name) =>
        name.startsWith(`.hopper-init-${process.pid}-id-`)
      )
    ).toBe(true);
    expect(stagedPaths.every((name) => name.endsWith(".tmp"))).toBe(true);
  });

  it("rolls back temp files and newly created directories on mid-write failure", async () => {
    const projectRoot = await createTempProjectDir();
    const manifest = createTestManifest();
    let writeCount = 0;

    const result = await writeStarterConfigFiles(projectRoot, manifest, {
      fs: {
        writeFileExclusive: async (filePath, content) => {
          writeCount += 1;

          if (writeCount === 4) {
            await writeFile(filePath, "partial", {
              flag: "wx",
              encoding: "utf-8",
            });
            throw new Error("Simulated disk full during temp staging");
          }

          await writeFile(filePath, content, { flag: "wx", encoding: "utf-8" });
        },
      },
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.reason).toBe("write-failed");
      expect(result.message).toContain("Simulated disk full");
    }

    const rootEntries = await readdir(projectRoot);
    expect(rootEntries).toEqual([]);
  });

  it("renames prompts before hopper.json and restores overwritten files on mid-rename failure", async () => {
    const projectRoot = await createTempProjectDir();
    const manifest = createTestManifest();

    await mkdir(path.join(projectRoot, ".hopper", "prompts"), {
      recursive: true,
    });
    await writeFile(
      path.join(projectRoot, "hopper.json"),
      '{"original":"config"}\n',
      "utf-8"
    );
    await writeFile(
      path.join(projectRoot, ".hopper", "prompts", "implement.md"),
      "# Original implement\n",
      "utf-8"
    );
    await writeFile(
      path.join(projectRoot, ".hopper", "unrelated.txt"),
      "stay\n",
      "utf-8"
    );

    const renamedTargets: string[] = [];

    const result = await writeStarterConfigFiles(projectRoot, manifest, {
      force: true,
      fs: {
        rename: async (oldPath, newPath) => {
          const rel = path.relative(projectRoot, newPath);
          renamedTargets.push(rel);

          if (rel === "hopper.json") {
            throw new Error("Simulated rename failure on hopper.json");
          }

          await rename(oldPath, newPath);
        },
      },
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.reason).toBe("write-failed");
    }

    expect(renamedTargets).toHaveLength(9);
    expect(renamedTargets.at(-1)).toBe("hopper.json");
    expect(
      renamedTargets
        .slice(0, 8)
        .every((rel) => rel.startsWith(`.hopper${path.sep}prompts${path.sep}`))
    ).toBe(true);

    expect(await readFile(path.join(projectRoot, "hopper.json"), "utf-8")).toBe(
      '{"original":"config"}\n'
    );
    expect(
      await readFile(
        path.join(projectRoot, ".hopper", "prompts", "implement.md"),
        "utf-8"
      )
    ).toBe("# Original implement\n");

    expect(
      await pathExists(path.join(projectRoot, ".hopper", "prompts", "ship.md"))
    ).toBe(false);

    expect(
      await readFile(
        path.join(projectRoot, ".hopper", "unrelated.txt"),
        "utf-8"
      )
    ).toBe("stay\n");
    const rootEntries = await readdir(projectRoot);

    const promptEntries = await readdir(
      path.join(projectRoot, ".hopper", "prompts")
    );

    expect(rootEntries.some((name) => name.endsWith(".tmp"))).toBe(false);
    expect(promptEntries.some((name) => name.endsWith(".tmp"))).toBe(false);
  });

  it("detects conflicts on the shared prompt files without --force and leaves disk untouched", async () => {
    const projectRoot = await createTempProjectDir();
    const manifest = createTestManifest();

    await mkdir(path.join(projectRoot, ".hopper", "prompts"), {
      recursive: true,
    });
    await writeFile(
      path.join(projectRoot, ".hopper", "prompts", "review-and-fix-shared.md"),
      "# Existing shared review and fix\n",
      "utf-8"
    );
    await writeFile(
      path.join(projectRoot, ".hopper", "prompts", "verify.md"),
      "# Existing verify\n",
      "utf-8"
    );

    const result = await writeStarterConfigFiles(projectRoot, manifest, {
      force: false,
    });

    expect(result.ok).toBe(false);

    if (result.ok || result.reason !== "conflicts") {
      throw new Error("Expected conflict failure on shared prompt files");
    }

    expect(result.conflicts).toEqual([
      ".hopper/prompts/review-and-fix-shared.md",
      ".hopper/prompts/verify.md",
    ]);
    expect(await pathExists(path.join(projectRoot, "hopper.json"))).toBe(false);
    expect(
      await readFile(
        path.join(
          projectRoot,
          ".hopper",
          "prompts",
          "review-and-fix-shared.md"
        ),
        "utf-8"
      )
    ).toBe("# Existing shared review and fix\n");
    expect(
      await readFile(
        path.join(projectRoot, ".hopper", "prompts", "verify.md"),
        "utf-8"
      )
    ).toBe("# Existing verify\n");
  });

  it("rolls back overwritten and created shared prompt files when a mid-write rename fails on verify.md", async () => {
    const projectRoot = await createTempProjectDir();
    const manifest = createTestManifest();

    await mkdir(path.join(projectRoot, ".hopper", "prompts"), {
      recursive: true,
    });
    await writeFile(
      path.join(projectRoot, ".hopper", "prompts", "review-and-fix-shared.md"),
      "# Original shared review and fix\n",
      "utf-8"
    );

    const result = await writeStarterConfigFiles(projectRoot, manifest, {
      force: true,
      fs: {
        rename: async (oldPath, newPath) => {
          const rel = path.relative(projectRoot, newPath);

          if (rel === path.join(".hopper", "prompts", "verify.md")) {
            throw new Error("Simulated rename failure on verify.md");
          }

          await rename(oldPath, newPath);
        },
      },
    });

    expect(result.ok).toBe(false);

    if (result.ok) {
      return;
    }

    expect(result.reason).toBe("write-failed");
    expect(result.message).toContain("verify.md");
    expect(
      await readFile(
        path.join(
          projectRoot,
          ".hopper",
          "prompts",
          "review-and-fix-shared.md"
        ),
        "utf-8"
      )
    ).toBe("# Original shared review and fix\n");
    expect(
      await pathExists(
        path.join(projectRoot, ".hopper", "prompts", "verify.md")
      )
    ).toBe(false);
    expect(
      await pathExists(
        path.join(projectRoot, ".hopper", "prompts", "implement.md")
      )
    ).toBe(false);
    expect(await pathExists(path.join(projectRoot, "hopper.json"))).toBe(false);

    const promptEntries = await readdir(
      path.join(projectRoot, ".hopper", "prompts")
    );

    expect(promptEntries).toEqual(["review-and-fix-shared.md"]);
  });

  it("overwrites the 8-prompt manifest and hopper.json with --force while leaving legacy unreferenced prompt files untouched", async () => {
    const projectRoot = await createTempProjectDir();
    const manifest = createTestManifest();

    await mkdir(path.join(projectRoot, ".hopper", "prompts"), {
      recursive: true,
    });
    await writeFile(
      path.join(projectRoot, "hopper.json"),
      '{"legacy":true}\n',
      "utf-8"
    );
    await writeFile(
      path.join(projectRoot, ".hopper", "prompts", "implement.md"),
      "# Old implement\n",
      "utf-8"
    );
    await writeFile(
      path.join(projectRoot, ".hopper", "prompts", "code-review-shared.md"),
      "# Legacy shared code review\n",
      "utf-8"
    );
    await writeFile(
      path.join(projectRoot, ".hopper", "prompts", "verify-shared.md"),
      "# Legacy shared verify\n",
      "utf-8"
    );

    const result = await writeStarterConfigFiles(projectRoot, manifest, {
      force: true,
    });

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    expect(result.written).toHaveLength(9);
    expect(
      await readFile(
        path.join(projectRoot, ".hopper", "prompts", "code-review-shared.md"),
        "utf-8"
      )
    ).toBe("# Legacy shared code review\n");
    expect(
      await readFile(
        path.join(projectRoot, ".hopper", "prompts", "verify-shared.md"),
        "utf-8"
      )
    ).toBe("# Legacy shared verify\n");

    const rawPromptEntries = await readdir(
      path.join(projectRoot, ".hopper", "prompts")
    );

    const promptEntries = rawPromptEntries.toSorted();

    expect(promptEntries).toEqual([
      "address-review.md",
      "code-review-shared.md",
      "fix-checks.md",
      "implement.md",
      "review-and-fix-shared.md",
      "review-spec.md",
      "review-standards.md",
      "ship.md",
      "verify-shared.md",
      "verify.md",
    ]);
  });
});
