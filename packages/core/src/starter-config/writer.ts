import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import type { StarterConfigManifestEntry } from "./builder.ts";

export const STARTER_CONFIG_FORCE_HINT =
  "Re-run with --force to overwrite existing Starter Config files.";

const NodeErrnoSchema = z.object({
  code: z.string(),
});

export type StarterConfigTargetAction = "create" | "overwrite";

export interface StarterConfigWritePlanEntry {
  relativePath: string;
  absolutePath: string;
  content: string;
  kind: "prompt" | "config";
  action: StarterConfigTargetAction;
}

export type StarterConfigUnsafeTargetKind =
  | "directory"
  | "symlink"
  | "non-regular";

export interface StarterConfigUnsafeTarget {
  relativePath: string;
  absolutePath: string;
  kind: StarterConfigUnsafeTargetKind;
}

export interface StarterConfigFilesystemAdapter {
  lstat: (
    filePath: string
  ) => Promise<Pick<Stats, "isDirectory" | "isFile" | "isSymbolicLink">>;
  realpath: (filePath: string) => Promise<string>;
  mkdir: (dirPath: string) => Promise<void>;
  readFile: (filePath: string) => Promise<Buffer>;
  writeFileExclusive: (filePath: string, content: string) => Promise<void>;
  writeFileOverwrite: (filePath: string, content: Buffer) => Promise<void>;
  rename: (oldPath: string, newPath: string) => Promise<void>;
  unlink: (filePath: string) => Promise<void>;
  rmdir: (dirPath: string) => Promise<void>;
}

export interface InspectStarterConfigWriteTargetsOptions {
  fs?: Partial<StarterConfigFilesystemAdapter>;
}

export interface WriteStarterConfigFilesOptions {
  force?: boolean;
  fs?: Partial<StarterConfigFilesystemAdapter>;
  tempId?: () => string;
}

export interface StarterConfigPreflightUnsafeParentFailure {
  ok: false;
  reason: "unsafe-parent";
  relativePath: string;
  message: string;
  hint: string;
}

export interface StarterConfigPreflightUnsafeTargetsFailure {
  ok: false;
  reason: "unsafe-targets";
  unsafeTargets: readonly StarterConfigUnsafeTarget[];
  message: string;
  hint: string;
}

export interface StarterConfigPreflightInspectFailure {
  ok: false;
  reason: "inspect-failed";
  relativePath: string;
  message: string;
  hint: string;
}

export interface StarterConfigPreflightSuccess {
  ok: true;
  projectRoot: string;
  plan: readonly StarterConfigWritePlanEntry[];
  conflicts: readonly string[];
  missingParentDirs: readonly string[];
}

export type StarterConfigPreflightResult =
  | StarterConfigPreflightSuccess
  | StarterConfigPreflightUnsafeParentFailure
  | StarterConfigPreflightUnsafeTargetsFailure
  | StarterConfigPreflightInspectFailure;

export interface StarterConfigWriteConflictsFailure {
  ok: false;
  reason: "conflicts";
  conflicts: readonly string[];
  plan: readonly StarterConfigWritePlanEntry[];
  message: string;
  hint: string;
}

export interface StarterConfigWriteErrorFailure {
  ok: false;
  reason: "write-failed";
  message: string;
  hint: string;
  rollbackWarnings: readonly string[];
}

export interface StarterConfigWriteSuccess {
  ok: true;
  projectRoot: string;
  written: readonly StarterConfigWritePlanEntry[];
}

export type StarterConfigWriteResult =
  | StarterConfigWriteSuccess
  | StarterConfigPreflightUnsafeParentFailure
  | StarterConfigPreflightUnsafeTargetsFailure
  | StarterConfigPreflightInspectFailure
  | StarterConfigWriteConflictsFailure
  | StarterConfigWriteErrorFailure;

const defaultFilesystemAdapter: StarterConfigFilesystemAdapter = {
  lstat: async (filePath) => await lstat(filePath),
  realpath: async (filePath) => await realpath(filePath),
  mkdir: async (dirPath) => {
    await mkdir(dirPath);
  },
  readFile: async (filePath) => await readFile(filePath),
  writeFileExclusive: async (filePath, content) => {
    await writeFile(filePath, content, { flag: "wx", encoding: "utf-8" });
  },
  writeFileOverwrite: async (filePath, content) => {
    await writeFile(filePath, content);
  },
  rename: async (oldPath, newPath) => {
    await rename(oldPath, newPath);
  },
  unlink: async (filePath) => {
    await unlink(filePath);
  },
  rmdir: async (dirPath) => {
    await rmdir(dirPath);
  },
};

const mergeFilesystemAdapter = (
  overrides?: Partial<StarterConfigFilesystemAdapter>
): StarterConfigFilesystemAdapter => ({
  ...defaultFilesystemAdapter,
  ...overrides,
});

const runSequentially = async <T>(
  items: readonly T[],
  fn: (item: T) => Promise<void>,
  index = 0
): Promise<void> => {
  const item = items[index];

  if (item === undefined) {
    return;
  }

  await fn(item);
  await runSequentially(items, fn, index + 1);
};

const isStrictlyWithinRoot = (
  rootRealpath: string,
  targetRealpath: string
): boolean => {
  const relative = path.relative(rootRealpath, targetRealpath);

  if (relative.length === 0 || path.isAbsolute(relative)) {
    return false;
  }

  return relative !== ".." && !relative.startsWith(`..${path.sep}`);
};

const collectOrderedParentDirs = (
  manifest: readonly StarterConfigManifestEntry[]
): string[] => {
  const parents = new Set<string>();

  for (const entry of manifest) {
    const normalized = entry.relativePath.replaceAll("\\", "/");
    const segments = normalized.split("/");
    let current = "";

    for (const segment of segments.slice(0, -1)) {
      if (segment.length === 0) {
        continue;
      }

      current = current.length === 0 ? segment : `${current}/${segment}`;
      parents.add(current);
    }
  }

  return [...parents].toSorted(
    (left, right) => left.split("/").length - right.split("/").length
  );
};

const orderManifestForCommit = (
  manifest: readonly StarterConfigManifestEntry[]
): readonly StarterConfigManifestEntry[] => {
  const prompts = manifest.filter((entry) => entry.kind === "prompt");
  const configs = manifest.filter((entry) => entry.kind === "config");

  return [...prompts, ...configs];
};

const inspectSingleParentDirectory = async (
  projectRoot: string,
  projectRootRealpath: string,
  parentRel: string,
  fsAdapter: StarterConfigFilesystemAdapter
): Promise<
  | { status: "ok" }
  | { status: "missing"; absPath: string }
  | StarterConfigPreflightUnsafeParentFailure
> => {
  const parentAbs = path.join(projectRoot, parentRel);
  let stats: Pick<Stats, "isDirectory" | "isFile" | "isSymbolicLink">;

  try {
    stats = await fsAdapter.lstat(parentAbs);
  } catch (error) {
    const errno = NodeErrnoSchema.safeParse(error);

    if (errno.success && errno.data.code === "ENOENT") {
      return { status: "missing", absPath: parentAbs };
    }

    const detail = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      reason: "unsafe-parent",
      relativePath: parentRel,
      message: `Cannot inspect parent directory \`${parentRel}\`: ${detail}`,
      hint: `Ensure \`${parentRel}\` is a real directory inside ${projectRoot} or remove it manually before retrying.`,
    };
  }

  if (stats.isSymbolicLink()) {
    return {
      ok: false,
      reason: "unsafe-parent",
      relativePath: parentRel,
      message: `Parent path \`${parentRel}\` is a symlink, not a real directory inside the project root.`,
      hint: `Remove or replace the \`${parentRel}\` symlink manually with a real directory before retrying.`,
    };
  }

  if (!stats.isDirectory()) {
    return {
      ok: false,
      reason: "unsafe-parent",
      relativePath: parentRel,
      message: `Parent path \`${parentRel}\` exists but is not a directory.`,
      hint: `Remove or rename \`${parentRel}\` manually so Hopper can create the directory.`,
    };
  }

  let resolvedParent: string;

  try {
    resolvedParent = await fsAdapter.realpath(parentAbs);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      reason: "unsafe-parent",
      relativePath: parentRel,
      message: `Cannot resolve real path of \`${parentRel}\`: ${detail}`,
      hint: `Ensure \`${parentRel}\` is a readable real directory inside ${projectRoot}.`,
    };
  }

  if (!isStrictlyWithinRoot(projectRootRealpath, resolvedParent)) {
    return {
      ok: false,
      reason: "unsafe-parent",
      relativePath: parentRel,
      message: `Parent directory \`${parentRel}\` resolves to ${resolvedParent}, which escapes the project root.`,
      hint: `Remove or replace \`${parentRel}\` manually so it stays strictly inside ${projectRoot}.`,
    };
  }

  return { status: "ok" };
};

const inspectParentDirectories = async (
  projectRoot: string,
  projectRootRealpath: string,
  parentRelativeDirs: readonly string[],
  fsAdapter: StarterConfigFilesystemAdapter
): Promise<
  | { ok: true; missingParentDirs: string[] }
  | StarterConfigPreflightUnsafeParentFailure
> => {
  const missingParentDirs: string[] = [];
  const missingSet = new Set<string>();
  let failure: StarterConfigPreflightUnsafeParentFailure | null = null;

  await runSequentially(parentRelativeDirs, async (parentRel) => {
    if (failure !== null) {
      return;
    }

    const parentAbs = path.join(projectRoot, parentRel);
    const parentOfParent = path.posix.dirname(parentRel);

    if (parentOfParent !== "." && missingSet.has(parentOfParent)) {
      missingSet.add(parentRel);
      missingParentDirs.push(parentAbs);

      return;
    }

    const result = await inspectSingleParentDirectory(
      projectRoot,
      projectRootRealpath,
      parentRel,
      fsAdapter
    );

    if ("ok" in result) {
      failure = result;

      return;
    }

    if (result.status === "missing") {
      missingSet.add(parentRel);
      missingParentDirs.push(result.absPath);
    }
  });

  if (failure !== null) {
    return failure;
  }

  return { ok: true, missingParentDirs };
};

type SingleTargetInspectionResult =
  | { status: "plan"; entry: StarterConfigWritePlanEntry; isConflict: boolean }
  | { status: "unsafe"; target: StarterConfigUnsafeTarget }
  | StarterConfigPreflightInspectFailure;

const inspectSingleTarget = async (
  resolvedProjectRoot: string,
  entry: StarterConfigManifestEntry,
  fsAdapter: StarterConfigFilesystemAdapter
): Promise<SingleTargetInspectionResult> => {
  const absolutePath = path.join(resolvedProjectRoot, entry.relativePath);

  let stats: Pick<Stats, "isDirectory" | "isFile" | "isSymbolicLink"> | null =
    null;

  try {
    stats = await fsAdapter.lstat(absolutePath);
  } catch (error) {
    const errno = NodeErrnoSchema.safeParse(error);

    if (!errno.success || errno.data.code !== "ENOENT") {
      const detail = error instanceof Error ? error.message : String(error);

      return {
        ok: false,
        reason: "inspect-failed",
        relativePath: entry.relativePath,
        message: `Cannot inspect target path \`${entry.relativePath}\`: ${detail}`,
        hint: `Inspect permissions on \`${entry.relativePath}\` before retrying.`,
      };
    }
  }

  if (stats === null) {
    return {
      status: "plan",
      isConflict: false,
      entry: {
        relativePath: entry.relativePath,
        absolutePath,
        content: entry.content,
        kind: entry.kind,
        action: "create",
      },
    };
  }

  if (stats.isSymbolicLink()) {
    return {
      status: "unsafe",
      target: {
        relativePath: entry.relativePath,
        absolutePath,
        kind: "symlink",
      },
    };
  }

  if (stats.isDirectory()) {
    return {
      status: "unsafe",
      target: {
        relativePath: entry.relativePath,
        absolutePath,
        kind: "directory",
      },
    };
  }

  if (!stats.isFile()) {
    return {
      status: "unsafe",
      target: {
        relativePath: entry.relativePath,
        absolutePath,
        kind: "non-regular",
      },
    };
  }

  return {
    status: "plan",
    isConflict: true,
    entry: {
      relativePath: entry.relativePath,
      absolutePath,
      content: entry.content,
      kind: entry.kind,
      action: "overwrite",
    },
  };
};

export const inspectStarterConfigWriteTargets = async (
  projectRoot: string,
  manifest: readonly StarterConfigManifestEntry[],
  options: InspectStarterConfigWriteTargetsOptions = {}
): Promise<StarterConfigPreflightResult> => {
  const fsAdapter = mergeFilesystemAdapter(options.fs);
  const resolvedProjectRoot = path.resolve(projectRoot);
  let projectRootRealpath: string;

  try {
    projectRootRealpath = await fsAdapter.realpath(resolvedProjectRoot);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      reason: "unsafe-parent",
      relativePath: ".",
      message: `Target project directory ${resolvedProjectRoot} cannot be resolved: ${detail}`,
      hint: "Ensure the target directory exists and is accessible.",
    };
  }

  const orderedManifest = orderManifestForCommit(manifest);
  const parentRelativeDirs = collectOrderedParentDirs(orderedManifest);

  const parentInspection = await inspectParentDirectories(
    resolvedProjectRoot,
    projectRootRealpath,
    parentRelativeDirs,
    fsAdapter
  );

  if (!parentInspection.ok) {
    return parentInspection;
  }

  const targetResults = await Promise.all(
    orderedManifest.map(
      async (entry) =>
        await inspectSingleTarget(resolvedProjectRoot, entry, fsAdapter)
    )
  );

  const unsafeTargets: StarterConfigUnsafeTarget[] = [];
  const conflicts: string[] = [];
  const plan: StarterConfigWritePlanEntry[] = [];

  for (const result of targetResults) {
    if ("ok" in result) {
      return result;
    }

    if (result.status === "unsafe") {
      unsafeTargets.push(result.target);
      continue;
    }

    if (result.isConflict) {
      conflicts.push(result.entry.relativePath);
    }

    plan.push(result.entry);
  }

  if (unsafeTargets.length > 0) {
    const summary = unsafeTargets
      .map((target) => `\`${target.relativePath}\` (${target.kind})`)
      .join(", ");

    return {
      ok: false,
      reason: "unsafe-targets",
      unsafeTargets,
      message: `Cannot write Starter Config because managed target path(s) are not regular files: ${summary}.`,
      hint: "Remove or replace the listed directory/symlink path(s) manually before re-running.",
    };
  }

  return {
    ok: true,
    projectRoot: resolvedProjectRoot,
    plan,
    conflicts,
    missingParentDirs: parentInspection.missingParentDirs,
  };
};

interface StagedTempEntry {
  tempPath: string;
  targetPath: string;
  action: StarterConfigTargetAction;
}

interface CommittedTargetEntry {
  targetPath: string;
  action: StarterConfigTargetAction;
}

const rollbackWriteState = async (
  fsAdapter: StarterConfigFilesystemAdapter,
  state: {
    pendingTemps: readonly StagedTempEntry[];
    committedTargets: readonly CommittedTargetEntry[];
    snapshots: ReadonlyMap<string, Buffer>;
    createdDirs: readonly string[];
  }
): Promise<string[]> => {
  const warnings: string[] = [];

  await Promise.all(
    state.pendingTemps.map(async (temp) => {
      try {
        await fsAdapter.unlink(temp.tempPath);
      } catch (error) {
        const errno = NodeErrnoSchema.safeParse(error);

        if (!errno.success || errno.data.code !== "ENOENT") {
          const detail = error instanceof Error ? error.message : String(error);
          warnings.push(
            `Failed to remove temp file ${temp.tempPath}: ${detail}`
          );
        }
      }
    })
  );

  await runSequentially(
    [...state.committedTargets].toReversed(),
    async (committed) => {
      if (committed.action === "overwrite") {
        const snapshot = state.snapshots.get(committed.targetPath);

        if (snapshot !== undefined) {
          try {
            await fsAdapter.writeFileOverwrite(committed.targetPath, snapshot);
          } catch (error) {
            const detail =
              error instanceof Error ? error.message : String(error);

            warnings.push(
              `Failed to restore ${committed.targetPath}: ${detail}`
            );
          }
        }

        return;
      }

      try {
        await fsAdapter.unlink(committed.targetPath);
      } catch (error) {
        const errno = NodeErrnoSchema.safeParse(error);

        if (!errno.success || errno.data.code !== "ENOENT") {
          const detail = error instanceof Error ? error.message : String(error);
          warnings.push(
            `Failed to remove newly created file ${committed.targetPath}: ${detail}`
          );
        }
      }
    }
  );

  await runSequentially(
    [...state.createdDirs].toReversed(),
    async (dirPath) => {
      try {
        await fsAdapter.rmdir(dirPath);
      } catch (error) {
        const errno = NodeErrnoSchema.safeParse(error);

        const ignorable =
          errno.success &&
          (errno.data.code === "ENOENT" || errno.data.code === "ENOTEMPTY");

        if (!ignorable) {
          const detail = error instanceof Error ? error.message : String(error);
          warnings.push(
            `Failed to remove newly created directory ${dirPath}: ${detail}`
          );
        }
      }
    }
  );

  return warnings;
};

export const writeStarterConfigFiles = async (
  projectRoot: string,
  manifest: readonly StarterConfigManifestEntry[],
  options: WriteStarterConfigFilesOptions = {}
): Promise<StarterConfigWriteResult> => {
  const fsAdapter = mergeFilesystemAdapter(options.fs);
  const force = options.force ?? false;
  const generateTempId = options.tempId ?? randomUUID;

  const inspection = await inspectStarterConfigWriteTargets(
    projectRoot,
    manifest,
    { fs: fsAdapter }
  );

  if (!inspection.ok) {
    return inspection;
  }

  if (!force && inspection.conflicts.length > 0) {
    return {
      ok: false,
      reason: "conflicts",
      conflicts: inspection.conflicts,
      plan: inspection.plan,
      message: `Existing Starter Config file(s) would be overwritten: ${inspection.conflicts.join(", ")}.`,
      hint: STARTER_CONFIG_FORCE_HINT,
    };
  }

  const createdDirs: string[] = [];
  const snapshots = new Map<string, Buffer>();
  const pendingTemps: StagedTempEntry[] = [];
  const committedTargets: CommittedTargetEntry[] = [];

  try {
    await runSequentially(inspection.missingParentDirs, async (dirPath) => {
      await fsAdapter.mkdir(dirPath);
      createdDirs.push(dirPath);
    });

    const overwriteEntries = inspection.plan.filter(
      (entry) => entry.action === "overwrite"
    );

    const readSnapshots = await Promise.all(
      overwriteEntries.map(async (entry) => ({
        path: entry.absolutePath,
        bytes: await fsAdapter.readFile(entry.absolutePath),
      }))
    );

    for (const item of readSnapshots) {
      snapshots.set(item.path, item.bytes);
    }

    await runSequentially(inspection.plan, async (entry) => {
      const siblingDir = path.dirname(entry.absolutePath);

      const tempPath = path.join(
        siblingDir,
        `.hopper-init-${process.pid}-${generateTempId()}.tmp`
      );

      pendingTemps.push({
        tempPath,
        targetPath: entry.absolutePath,
        action: entry.action,
      });
      await fsAdapter.writeFileExclusive(tempPath, entry.content);
    });

    const commitQueue = [...pendingTemps];

    await runSequentially(commitQueue, async (next) => {
      await fsAdapter.rename(next.tempPath, next.targetPath);
      const idx = pendingTemps.indexOf(next);

      if (idx !== -1) {
        pendingTemps.splice(idx, 1);
      }

      committedTargets.push({
        targetPath: next.targetPath,
        action: next.action,
      });
    });
  } catch (error) {
    const rollbackWarnings = await rollbackWriteState(fsAdapter, {
      pendingTemps,
      committedTargets,
      snapshots,
      createdDirs,
    });

    const detail = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      reason: "write-failed",
      message: `Failed to write Starter Config files: ${detail}`,
      hint: "Verify filesystem permissions and available disk space, then retry.",
      rollbackWarnings,
    };
  }

  return {
    ok: true,
    projectRoot: inspection.projectRoot,
    written: inspection.plan,
  };
};
