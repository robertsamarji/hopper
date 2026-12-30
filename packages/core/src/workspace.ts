import crypto from "node:crypto";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runShellCommand } from "./command-runner.ts";
import type {
  CommandExecutionResult,
  ShellCommandProcessRunner,
} from "./command-runner.ts";
import { buildGitHubChildEnv } from "./github-auth.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type { GitHubOriginRepo } from "./github-validation.ts";
import type { WorkspaceWorktree } from "./hopper-config-schema.ts";
import {
  DEFAULT_CANCEL_GRACE_PERIOD_MS,
  isAnySignalAborted,
  runDetachedProcess,
} from "./process-group.ts";
import type { SecretRedactor } from "./redaction.ts";
import { getErrnoCodeFromError, resolveStateDir } from "./runtime.ts";
import type { XdgPathOptions } from "./runtime.ts";

export const HOPPER_WORKSPACE_MODE_ENV = "HOPPER_WORKSPACE_MODE";
export const HOPPER_BASE_BRANCH_ENV = "HOPPER_BASE_BRANCH";

const WORKTREES_DIR_NAME = "worktrees";
const WORKTREE_STATE_DIR_MODE = 0o700;
const GIT_LOCAL_TIMEOUT_MS = 30_000;
const GIT_FETCH_TIMEOUT_MS = 120_000;
const GIT_KILL_GRACE_PERIOD_MS = 1000;
const GIT_USAGE_EXIT_CODE = 129;
const FALLBACK_BASE_BRANCH = "main";
const UNSAFE_PATH_SEGMENT_PATTERN = /[^A-Za-z0-9._-]+/gu;
const ORIGIN_PREFIX = "origin/";
const SHELL_SAFE_TOKEN_PATTERN = /^[A-Za-z0-9_./:-]+$/u;
const LINE_SPLIT_PATTERN = /\r?\n/u;
const GIT_PORCELAIN_STATUS_PREFIX_LENGTH = 3;
const MAX_SHADOWING_NOTICE_PATHS = 5;

const AGY_CUSTOMIZATION_PATHS = [
  ".agents/skills",
  ".agent/skills",
  "_agents/skills",
  "_agent/skills",
  ".agents/skills.json",
  "AGENTS.md",
] as const;

export interface ProvisionWorktreeOptions {
  projectRoot: string;
  originRepo: GitHubOriginRepo;
  worktreeConfig: WorkspaceWorktree;
  keepWorktree: boolean;
  runSlug: string;
  auth: ResolvedGitHubAuth;
  env: NodeJS.ProcessEnv;
  homeDir?: string;
  signal?: AbortSignal;
  forceKillSignal?: AbortSignal;
  redactor: SecretRedactor;
  fetchDefaultBranch: () => Promise<string | null>;
  runCommandProcess?: ShellCommandProcessRunner;
  checkMainRepoCustomizationShadowing?: boolean;
  onNotice: (line: string) => void;
}

export interface AttachWorktreeOptions {
  projectRoot: string;
  worktreePath: string;
  baseBranch: string | null;
  worktreeConfig: WorkspaceWorktree;
  keepWorktree: boolean;
  auth: ResolvedGitHubAuth;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  forceKillSignal?: AbortSignal;
  redactor: SecretRedactor;
  fetchDefaultBranch: () => Promise<string | null>;
  checkMainRepoCustomizationShadowing?: boolean;
  onNotice: (line: string) => void;
}

export type WorktreeRunOutcome = "succeeded" | "failed" | "interrupted";

export type WorktreeFinalizationResult =
  | { readonly cleanAndRemoteSafe: true }
  | {
      readonly cleanAndRemoteSafe: false;
      readonly reason: string;
      readonly excerpt?: string;
    };

export interface ProvisionedWorktree {
  readonly worktreePath: string;
  readonly baseBranch: string;
  readonly gitCommonDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly finalize: (
    outcome: WorktreeRunOutcome
  ) => Promise<WorktreeFinalizationResult>;
}

export type ProvisionWorktreeResult =
  | { ok: true; worktree: ProvisionedWorktree }
  | { ok: false; kind: "interrupted"; message: string }
  | { ok: false; kind: "failed"; message: string; excerpt?: string };

interface GitCommandResult {
  status: "exited" | "signaled" | "timed_out" | "interrupted" | "error";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  errorMessage?: string;
}

const sanitizePathSegment = (raw: string): string => {
  const sanitized = raw
    .replace(UNSAFE_PATH_SEGMENT_PATTERN, "-")
    .replaceAll(/^-+|-+$/gu, "");

  return sanitized.length > 0 ? sanitized : "workspace";
};

const quoteShellArg = (value: string): string => {
  if (SHELL_SAFE_TOKEN_PATTERN.test(value)) {
    return value;
  }

  return `'${value.replaceAll("'", "'\\''")}'`;
};

export const resolveWorktreesRootDir = (options: XdgPathOptions = {}): string =>
  path.join(resolveStateDir(options), WORKTREES_DIR_NAME);

export const resolveLegacyWorktreePath = (options: {
  owner: string;
  repo: string;
  issueNumber: number;
  runId: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): string => {
  const worktreesRoot = resolveWorktreesRootDir({
    env: options.env,
    homeDir: options.homeDir,
  });

  const repoDir = path.join(
    worktreesRoot,
    sanitizePathSegment(`${options.owner}-${options.repo}`)
  );

  return path.join(
    repoDir,
    sanitizePathSegment(
      generateWorktreeRunSlug({
        issueNumber: options.issueNumber,
        runId: options.runId,
      })
    )
  );
};

export const generateWorktreeRunSlug = (input: {
  issueNumber: number;
  runId: string | null;
}): string => {
  if (input.runId !== null && input.runId.trim().length > 0) {
    return `issue-${input.issueNumber}-${sanitizePathSegment(input.runId)}`;
  }

  const suffix = crypto.randomBytes(4).toString("hex");

  return `issue-${input.issueNumber}-${suffix}`;
};

const runGit = async (options: {
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  forceKillSignal?: AbortSignal;
}): Promise<GitCommandResult> => {
  const result = await runDetachedProcess({
    command: "git",
    args: [...options.args],
    cwd: options.cwd,
    env: {
      ...options.env,
      GIT_TERMINAL_PROMPT: "0",
    },
    timeoutMs: options.timeoutMs ?? GIT_LOCAL_TIMEOUT_MS,
    timeoutGracePeriodMs: GIT_KILL_GRACE_PERIOD_MS,
    signal: options.signal,
    forceKillSignal: options.forceKillSignal,
    cancelGracePeriodMs: DEFAULT_CANCEL_GRACE_PERIOD_MS,
  });

  if (result.status === "exited") {
    return {
      status: "exited",
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  if (result.status === "error") {
    return {
      status: "error",
      exitCode: null,
      stdout: result.stdout,
      stderr: result.stderr,
      errorMessage: result.errorMessage,
    };
  }

  return {
    status: result.status,
    exitCode: null,
    stdout: result.stdout,
    stderr: result.stderr,
  };
};

const selectFailureExcerpt = (
  stderr: string,
  stdout: string,
  fallback: string
): string => {
  if (stderr.trim().length > 0) {
    return stderr;
  }

  if (stdout.trim().length > 0) {
    return stdout;
  }

  return fallback;
};

const formatGitFailureExcerpt = (
  result: GitCommandResult,
  redactor: SecretRedactor
): string | undefined => {
  const raw = selectFailureExcerpt(
    result.stderr,
    result.stdout,
    result.errorMessage ?? ""
  );

  const trimmed = redactor.redact(raw).trim();

  return trimmed.length > 0 ? trimmed : undefined;
};

const formatCommandFailureExcerpt = (
  result: CommandExecutionResult
): string | undefined => {
  const fallback = result.status === "error" ? result.errorMessage : "";

  const trimmed = selectFailureExcerpt(
    result.stderr,
    result.stdout,
    fallback
  ).trim();

  return trimmed.length > 0 ? trimmed : undefined;
};

const ensureRestrictedDir = async (dirPath: string): Promise<void> => {
  await mkdir(dirPath, { recursive: true, mode: WORKTREE_STATE_DIR_MODE });

  try {
    await chmod(dirPath, WORKTREE_STATE_DIR_MODE);
  } catch {
    // Ignore chmod failures on filesystems that do not support POSIX modes.
  }
};

const ensureWorktreeParentDirs = async (options: {
  owner: string;
  repo: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): Promise<string> => {
  const stateDir = resolveStateDir({
    env: options.env,
    homeDir: options.homeDir,
  });

  const worktreesRoot = path.join(stateDir, WORKTREES_DIR_NAME);

  const repoDir = path.join(
    worktreesRoot,
    sanitizePathSegment(`${options.owner}-${options.repo}`)
  );

  await ensureRestrictedDir(stateDir);
  await ensureRestrictedDir(worktreesRoot);
  await ensureRestrictedDir(repoDir);

  return repoDir;
};

const resolveAutoBaseBranch = async (options: {
  projectRoot: string;
  gitEnv: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  forceKillSignal?: AbortSignal;
  fetchDefaultBranch: () => Promise<string | null>;
}): Promise<
  { ok: true; baseBranch: string } | { ok: false; kind: "interrupted" }
> => {
  const symbolicRef = await runGit({
    args: ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
    cwd: options.projectRoot,
    env: options.gitEnv,
    signal: options.signal,
    forceKillSignal: options.forceKillSignal,
  });

  if (
    symbolicRef.status === "interrupted" ||
    isAnySignalAborted(options.signal, options.forceKillSignal)
  ) {
    return { ok: false, kind: "interrupted" };
  }

  if (symbolicRef.status === "exited" && symbolicRef.exitCode === 0) {
    const trimmed = symbolicRef.stdout.trim();

    if (trimmed.startsWith(ORIGIN_PREFIX)) {
      const stripped = trimmed.slice(ORIGIN_PREFIX.length).trim();

      if (stripped.length > 0) {
        return { ok: true, baseBranch: stripped };
      }
    }
  }

  try {
    const githubDefault = await options.fetchDefaultBranch();

    if (isAnySignalAborted(options.signal, options.forceKillSignal)) {
      return { ok: false, kind: "interrupted" };
    }

    if (githubDefault !== null && githubDefault.trim().length > 0) {
      return { ok: true, baseBranch: githubDefault.trim() };
    }
  } catch {
    if (isAnySignalAborted(options.signal, options.forceKillSignal)) {
      return { ok: false, kind: "interrupted" };
    }
  }

  return { ok: true, baseBranch: FALLBACK_BASE_BRANCH };
};

const isPathStrictlyInside = (
  canonicalRoot: string,
  canonicalTarget: string
): boolean => {
  const relative = path.relative(canonicalRoot, canonicalTarget);

  if (relative.length === 0 || path.isAbsolute(relative)) {
    return false;
  }

  return relative !== ".." && !relative.startsWith(`..${path.sep}`);
};

export const validateCopyFileLexicalPath = (entry: string): string | null => {
  if (entry.includes("\0")) {
    return `Workspace copyFiles entry ${JSON.stringify(entry)} contains a NUL byte.`;
  }

  if (
    entry.startsWith("/") ||
    entry.startsWith("\\") ||
    path.isAbsolute(entry) ||
    path.win32.isAbsolute(entry)
  ) {
    return `Workspace copyFiles entry ${JSON.stringify(entry)} must be a relative path inside the repository root.`;
  }

  if (entry.endsWith("/") || entry.endsWith("\\")) {
    return `Workspace copyFiles entry ${JSON.stringify(entry)} must not end with a trailing path separator.`;
  }

  const normalized = path.posix.normalize(entry.replaceAll("\\", "/"));

  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    return `Workspace copyFiles entry ${JSON.stringify(entry)} escapes the repository root via \`..\`.`;
  }

  return null;
};

const verifyAncestorsStayInsideRoot = async (
  canonicalRoot: string,
  candidatePath: string
): Promise<boolean> => {
  let current = path.dirname(candidatePath);

  while (current !== path.dirname(current)) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- Walking upward to the nearest existing ancestor directory.
      const resolved = await realpath(current);

      return (
        resolved === canonicalRoot ||
        isPathStrictlyInside(canonicalRoot, resolved)
      );
    } catch (error) {
      const code = error instanceof Error ? getErrnoCodeFromError(error) : null;

      if (code === "ENOENT") {
        current = path.dirname(current);
        continue;
      }

      return false;
    }
  }

  return false;
};

interface PlannedCopyFile {
  realSource: string;
  destPath: string;
  isDirectory: boolean;
}

const collectValidatedCopyPlan = async (options: {
  canonicalRoot: string;
  sourcePath: string;
  destPath: string;
  entryLabel: string;
  plan: PlannedCopyFile[];
}): Promise<{ ok: true } | { ok: false; message: string }> => {
  const realSource = await realpath(options.sourcePath);

  if (!isPathStrictlyInside(options.canonicalRoot, realSource)) {
    return {
      ok: false,
      message: `Workspace copyFiles entry ${JSON.stringify(options.entryLabel)} resolves outside the repository root via symlink.`,
    };
  }

  const stats = await lstat(realSource);

  if (stats.isDirectory()) {
    options.plan.push({
      realSource,
      destPath: options.destPath,
      isDirectory: true,
    });

    const children = await readdir(realSource);

    for (const child of children) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential validation keeps error reporting deterministic.
      const childResult = await collectValidatedCopyPlan({
        canonicalRoot: options.canonicalRoot,
        sourcePath: path.join(realSource, child),
        destPath: path.join(options.destPath, child),
        entryLabel: path.posix.join(options.entryLabel, child),
        plan: options.plan,
      });

      if (!childResult.ok) {
        return childResult;
      }
    }

    return { ok: true };
  }

  options.plan.push({
    realSource,
    destPath: options.destPath,
    isDirectory: false,
  });

  return { ok: true };
};

const planWorkspaceCopyEntry = async (options: {
  canonicalRoot: string;
  worktreePath: string;
  entry: string;
  plan: PlannedCopyFile[];
  missingEntries: string[];
}): Promise<{ ok: true } | { ok: false; message: string }> => {
  const lexicalError = validateCopyFileLexicalPath(options.entry);

  if (lexicalError !== null) {
    return { ok: false, message: lexicalError };
  }

  const normalizedPosix = path.posix.normalize(
    options.entry.replaceAll("\\", "/")
  );

  const sourcePath = path.resolve(options.canonicalRoot, normalizedPosix);
  const destPath = path.resolve(options.worktreePath, normalizedPosix);

  if (!isPathStrictlyInside(options.canonicalRoot, sourcePath)) {
    return {
      ok: false,
      message: `Workspace copyFiles entry ${JSON.stringify(options.entry)} escapes the repository root.`,
    };
  }

  const ancestorsSafe = await verifyAncestorsStayInsideRoot(
    options.canonicalRoot,
    sourcePath
  );

  if (!ancestorsSafe) {
    return {
      ok: false,
      message: `Workspace copyFiles entry ${JSON.stringify(options.entry)} traverses a symlink outside the repository root.`,
    };
  }

  try {
    await lstat(sourcePath);
  } catch (error) {
    const code = error instanceof Error ? getErrnoCodeFromError(error) : null;

    if (code === "ENOENT") {
      options.missingEntries.push(options.entry);

      return { ok: true };
    }

    const detail = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      message: `Failed to inspect workspace copyFiles entry ${JSON.stringify(options.entry)}: ${detail}`,
    };
  }

  try {
    return await collectValidatedCopyPlan({
      canonicalRoot: options.canonicalRoot,
      sourcePath,
      destPath,
      entryLabel: options.entry,
      plan: options.plan,
    });
  } catch (error) {
    const code = error instanceof Error ? getErrnoCodeFromError(error) : null;

    if (code === "ENOENT") {
      return {
        ok: false,
        message: `Workspace copyFiles entry ${JSON.stringify(options.entry)} is a broken symlink and cannot be copied.`,
      };
    }

    const detail = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      message: `Failed to validate workspace copyFiles entry ${JSON.stringify(options.entry)}: ${detail}`,
    };
  }
};

const copyWorkspaceFiles = async (options: {
  projectRoot: string;
  worktreePath: string;
  copyFiles: readonly string[];
  onNotice: (line: string) => void;
}): Promise<{ ok: true } | { ok: false; message: string }> => {
  if (options.copyFiles.length === 0) {
    return { ok: true };
  }

  const canonicalRoot = await realpath(options.projectRoot);
  const plan: PlannedCopyFile[] = [];
  const missingEntries: string[] = [];

  // Phase 1: Validate every copyFiles entry before copying any file so a
  // later escaping entry never leaves partial copies behind.
  for (const entry of options.copyFiles) {
    // oxlint-disable-next-line no-await-in-loop -- Validate entries sequentially in configured order.
    const planned = await planWorkspaceCopyEntry({
      canonicalRoot,
      worktreePath: options.worktreePath,
      entry,
      plan,
      missingEntries,
    });

    if (!planned.ok) {
      return planned;
    }
  }

  // Phase 2: Emit notices for missing entries and execute the validated copy plan.
  for (const missing of missingEntries) {
    options.onNotice(
      `Notice: Skipping missing workspace copyFiles entry "${missing}".`
    );
  }

  for (const item of plan) {
    if (item.isDirectory) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential copy preserves deterministic order.
      await mkdir(item.destPath, { recursive: true });
      continue;
    }

    // oxlint-disable-next-line no-await-in-loop -- Sequential copy preserves deterministic order.
    await mkdir(path.dirname(item.destPath), { recursive: true });
    // oxlint-disable-next-line no-await-in-loop -- Sequential copy preserves deterministic order.
    await copyFile(item.realSource, item.destPath);
  }

  return { ok: true };
};

interface WorktreeRemovalContext {
  projectRoot: string;
  worktreePath: string;
  gitEnv: NodeJS.ProcessEnv;
  redactor: SecretRedactor;
  onNotice: (line: string) => void;
}

interface WorktreeLifecycleContext extends WorktreeRemovalContext {
  baseBranch: string;
  gitCommonDir: string;
}

const formatPreservedWorktreeNotice = (
  worktreePath: string,
  reason: string
): string =>
  `Preserved worktree at ${worktreePath} (${reason}). Remove with: git worktree remove ${quoteShellArg(worktreePath)}`;

const removeWorktreeAndPrune = async (
  ctx: WorktreeRemovalContext,
  force: boolean
): Promise<boolean> => {
  const args = force
    ? ["worktree", "remove", "--force", ctx.worktreePath]
    : ["worktree", "remove", ctx.worktreePath];

  const removeResult = await runGit({
    args,
    cwd: ctx.projectRoot,
    env: ctx.gitEnv,
  });

  const removedOk =
    removeResult.status === "exited" && removeResult.exitCode === 0;

  if (!removedOk) {
    const excerpt = formatGitFailureExcerpt(removeResult, ctx.redactor);

    ctx.onNotice(
      `Warning: Failed to remove worktree at ${ctx.worktreePath}${excerpt === undefined ? "." : `: ${excerpt}`}`
    );
  }

  await runGit({
    args: ["worktree", "prune"],
    cwd: ctx.projectRoot,
    env: ctx.gitEnv,
  });

  return removedOk;
};

const createProvisioningRollback = (
  ctx: WorktreeRemovalContext,
  keepWorktree: boolean
): (() => Promise<void>) => {
  let rolledBack = false;

  return async (): Promise<void> => {
    if (rolledBack) {
      return;
    }

    rolledBack = true;

    if (keepWorktree) {
      ctx.onNotice(
        formatPreservedWorktreeNotice(ctx.worktreePath, "--keep-worktree")
      );

      return;
    }

    await removeWorktreeAndPrune(ctx, true);
  };
};

const checkBranchChangesMatchRemoteBase = async (
  ctx: Pick<WorktreeLifecycleContext, "worktreePath" | "gitEnv">,
  remoteRef: string
): Promise<boolean> => {
  const mergeBaseResult = await runGit({
    args: ["merge-base", remoteRef, "HEAD"],
    cwd: ctx.worktreePath,
    env: ctx.gitEnv,
  });

  if (mergeBaseResult.status !== "exited" || mergeBaseResult.exitCode !== 0) {
    return false;
  }

  const mergeBase = mergeBaseResult.stdout.trim();

  if (mergeBase.length === 0) {
    return false;
  }

  const changedPathsResult = await runGit({
    args: ["diff", "--name-only", "-z", "--no-renames", mergeBase, "HEAD"],
    cwd: ctx.worktreePath,
    env: ctx.gitEnv,
  });

  if (
    changedPathsResult.status !== "exited" ||
    changedPathsResult.exitCode !== 0
  ) {
    return false;
  }

  const changedPaths = changedPathsResult.stdout
    .split("\0")
    .filter((entry) => entry.length > 0);

  if (changedPaths.length === 0) {
    return true;
  }

  const pathDiffResult = await runGit({
    args: ["diff", "--quiet", "HEAD", remoteRef, "--", ...changedPaths],
    cwd: ctx.worktreePath,
    env: ctx.gitEnv,
  });

  return pathDiffResult.status === "exited" && pathDiffResult.exitCode === 0;
};

const checkHeadContainedInRemoteBase = async (
  ctx: Pick<
    WorktreeLifecycleContext,
    "worktreePath" | "gitCommonDir" | "gitEnv"
  >,
  remoteRef: string
): Promise<boolean> => {
  const remoteTreeResult = await runGit({
    args: ["rev-parse", `${remoteRef}^{tree}`],
    cwd: ctx.worktreePath,
    env: ctx.gitEnv,
  });

  if (remoteTreeResult.status !== "exited" || remoteTreeResult.exitCode !== 0) {
    return false;
  }

  const remoteTree = remoteTreeResult.stdout.trim();

  if (remoteTree.length === 0) {
    return false;
  }

  const tempObjectDir = await mkdtemp(
    path.join(os.tmpdir(), "hopper-merge-tree-")
  );

  try {
    const rawExistingObjectDir = ctx.gitEnv.GIT_OBJECT_DIRECTORY;

    const existingObjectDir =
      rawExistingObjectDir !== undefined && rawExistingObjectDir.length > 0
        ? path.resolve(ctx.worktreePath, rawExistingObjectDir)
        : path.join(ctx.gitCommonDir, "objects");

    const existingAlternates = ctx.gitEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES;

    const alternateObjectDirs =
      existingAlternates !== undefined && existingAlternates.length > 0
        ? `${existingObjectDir}${path.delimiter}${existingAlternates}`
        : existingObjectDir;

    const mergeTreeResult = await runGit({
      args: ["merge-tree", "--write-tree", "--no-messages", remoteRef, "HEAD"],
      cwd: ctx.worktreePath,
      env: {
        ...ctx.gitEnv,
        GIT_OBJECT_DIRECTORY: tempObjectDir,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateObjectDirs,
      },
    });

    if (mergeTreeResult.status === "exited" && mergeTreeResult.exitCode === 0) {
      const mergedTree = mergeTreeResult.stdout
        .trim()
        .split(/\r?\n/u)[0]
        ?.trim();

      return mergedTree !== undefined && mergedTree === remoteTree;
    }

    if (
      mergeTreeResult.status === "exited" &&
      mergeTreeResult.exitCode === GIT_USAGE_EXIT_CODE
    ) {
      return await checkBranchChangesMatchRemoteBase(ctx, remoteRef);
    }

    return false;
  } finally {
    await rm(tempObjectDir, { recursive: true, force: true });
  }
};

const checkWorktreeRemoteSafety = async (
  ctx: Pick<
    WorktreeLifecycleContext,
    "worktreePath" | "baseBranch" | "gitCommonDir" | "gitEnv"
  >
): Promise<boolean> => {
  const remoteRef = `origin/${ctx.baseBranch}`;

  const ancestorResult = await runGit({
    args: ["merge-base", "--is-ancestor", "HEAD", remoteRef],
    cwd: ctx.worktreePath,
    env: ctx.gitEnv,
  });

  if (ancestorResult.status === "exited" && ancestorResult.exitCode === 0) {
    return true;
  }

  const diffResult = await runGit({
    args: ["diff", "--quiet", "HEAD", remoteRef],
    cwd: ctx.worktreePath,
    env: ctx.gitEnv,
  });

  if (diffResult.status === "exited" && diffResult.exitCode === 0) {
    return true;
  }

  const aheadResult = await runGit({
    args: ["rev-list", "--count", "@{u}..HEAD"],
    cwd: ctx.worktreePath,
    env: ctx.gitEnv,
  });

  if (
    aheadResult.status === "exited" &&
    aheadResult.exitCode === 0 &&
    aheadResult.stdout.trim() === "0"
  ) {
    return true;
  }

  return await checkHeadContainedInRemoteBase(ctx, remoteRef);
};

const formatHygieneFailureReason = (input: {
  dirty: boolean;
  fetchFailed: boolean;
  baseBranch: string;
}): string => {
  if (input.dirty && input.fetchFailed) {
    return `worktree has uncommitted changes and could not fetch \`origin/${input.baseBranch}\` to verify remote safety`;
  }

  if (input.dirty) {
    return "worktree has uncommitted changes";
  }

  if (input.fetchFailed) {
    return `could not fetch \`origin/${input.baseBranch}\` to verify remote safety`;
  }

  return `worktree has unpushed commits not on \`origin/${input.baseBranch}\` or upstream`;
};

const inspectWorktreeHygiene = async (
  ctx: WorktreeLifecycleContext
): Promise<WorktreeFinalizationResult> => {
  const fetchResult = await runGit({
    args: ["fetch", "origin", ctx.baseBranch],
    cwd: ctx.projectRoot,
    env: ctx.gitEnv,
    timeoutMs: GIT_FETCH_TIMEOUT_MS,
  });

  const fetchFailed =
    fetchResult.status !== "exited" || fetchResult.exitCode !== 0;

  const statusResult = await runGit({
    args: ["status", "--porcelain"],
    cwd: ctx.worktreePath,
    env: ctx.gitEnv,
  });

  const statusFailed =
    statusResult.status !== "exited" || statusResult.exitCode !== 0;

  const dirty = statusFailed || statusResult.stdout.trim().length > 0;

  if (fetchFailed) {
    const excerpt =
      statusFailed || dirty
        ? formatGitFailureExcerpt(statusResult, ctx.redactor)
        : formatGitFailureExcerpt(fetchResult, ctx.redactor);

    return {
      cleanAndRemoteSafe: false,
      reason: formatHygieneFailureReason({
        dirty,
        fetchFailed: true,
        baseBranch: ctx.baseBranch,
      }),
      excerpt,
    };
  }

  const remoteSafe = await checkWorktreeRemoteSafety(ctx);

  if (!dirty && remoteSafe) {
    return { cleanAndRemoteSafe: true };
  }

  const reason =
    dirty && !remoteSafe
      ? "worktree has uncommitted changes and unpushed commits"
      : formatHygieneFailureReason({
          dirty,
          fetchFailed: false,
          baseBranch: ctx.baseBranch,
        });

  let excerpt: string | undefined;

  if (dirty) {
    if (statusFailed) {
      excerpt = formatGitFailureExcerpt(statusResult, ctx.redactor);
    } else {
      const redactedStatus = ctx.redactor.redact(statusResult.stdout).trim();

      if (redactedStatus.length > 0) {
        excerpt = redactedStatus;
      }
    }
  }

  return {
    cleanAndRemoteSafe: false,
    reason,
    excerpt,
  };
};

const isBranchCheckedOutElsewhere = async (
  ctx: Pick<WorktreeLifecycleContext, "projectRoot" | "gitEnv">,
  branchName: string
): Promise<boolean> => {
  const listResult = await runGit({
    args: ["worktree", "list", "--porcelain"],
    cwd: ctx.projectRoot,
    env: ctx.gitEnv,
  });

  if (listResult.status !== "exited" || listResult.exitCode !== 0) {
    return true;
  }

  const targetLine = `branch refs/heads/${branchName}`;

  for (const line of listResult.stdout.split(/\r?\n/u)) {
    if (line === targetLine) {
      return true;
    }
  }

  return false;
};

const removeCleanWorktreeAndBranch = async (
  ctx: WorktreeLifecycleContext
): Promise<void> => {
  const branchResult = await runGit({
    args: ["branch", "--show-current"],
    cwd: ctx.worktreePath,
    env: ctx.gitEnv,
  });

  const checkedOutBranch =
    branchResult.status === "exited" && branchResult.exitCode === 0
      ? branchResult.stdout.trim()
      : "";

  const removedOk = await removeWorktreeAndPrune(ctx, false);

  if (
    !removedOk ||
    checkedOutBranch.length === 0 ||
    checkedOutBranch === ctx.baseBranch
  ) {
    return;
  }

  const checkedOutElsewhere = await isBranchCheckedOutElsewhere(
    ctx,
    checkedOutBranch
  );

  if (checkedOutElsewhere) {
    return;
  }

  const deleteBranchResult = await runGit({
    args: ["branch", "-D", checkedOutBranch],
    cwd: ctx.projectRoot,
    env: ctx.gitEnv,
  });

  if (
    deleteBranchResult.status !== "exited" ||
    deleteBranchResult.exitCode !== 0
  ) {
    const excerpt = formatGitFailureExcerpt(deleteBranchResult, ctx.redactor);

    ctx.onNotice(
      `Warning: Failed to delete local ticket branch "${checkedOutBranch}"${excerpt === undefined ? "." : `: ${excerpt}`}`
    );
  }
};

const resolveCleanWorktreePreservationReason = (options: {
  keepWorktree: boolean;
  cleanup: WorkspaceWorktree["cleanup"];
  outcome: WorktreeRunOutcome;
}): string | null => {
  if (options.keepWorktree) {
    return "--keep-worktree";
  }

  if (options.cleanup === "never") {
    return 'cleanup policy is "never"';
  }

  if (options.cleanup === "on-success" && options.outcome !== "succeeded") {
    return `run ${options.outcome} under cleanup "on-success"`;
  }

  return null;
};

const createWorktreeFinalizer = (
  ctx: WorktreeLifecycleContext,
  options: {
    keepWorktree: boolean;
    cleanup: WorkspaceWorktree["cleanup"];
  }
): ((outcome: WorktreeRunOutcome) => Promise<WorktreeFinalizationResult>) => {
  let cachedResult: WorktreeFinalizationResult | null = null;

  return async (
    outcome: WorktreeRunOutcome
  ): Promise<WorktreeFinalizationResult> => {
    if (cachedResult !== null) {
      return cachedResult;
    }

    const hygiene = await inspectWorktreeHygiene(ctx);

    if (!hygiene.cleanAndRemoteSafe) {
      ctx.onNotice(
        formatPreservedWorktreeNotice(ctx.worktreePath, hygiene.reason)
      );

      cachedResult = hygiene;

      return cachedResult;
    }

    const preserveReason = resolveCleanWorktreePreservationReason({
      keepWorktree: options.keepWorktree,
      cleanup: options.cleanup,
      outcome,
    });

    if (preserveReason !== null) {
      ctx.onNotice(
        formatPreservedWorktreeNotice(ctx.worktreePath, preserveReason)
      );

      cachedResult = { cleanAndRemoteSafe: true };

      return cachedResult;
    }

    await removeCleanWorktreeAndBranch(ctx);
    cachedResult = { cleanAndRemoteSafe: true };

    return cachedResult;
  };
};

const resolveConfiguredBaseBranch = async (
  options: Pick<
    ProvisionWorktreeOptions,
    | "projectRoot"
    | "worktreeConfig"
    | "signal"
    | "forceKillSignal"
    | "fetchDefaultBranch"
  >,
  gitEnv: NodeJS.ProcessEnv
): Promise<
  { ok: true; baseBranch: string } | { ok: false; kind: "interrupted" }
> => {
  if (options.worktreeConfig.baseBranch.mode === "branch") {
    return { ok: true, baseBranch: options.worktreeConfig.baseBranch.name };
  }

  return await resolveAutoBaseBranch({
    projectRoot: options.projectRoot,
    gitEnv,
    signal: options.signal,
    forceKillSignal: options.forceKillSignal,
    fetchDefaultBranch: options.fetchDefaultBranch,
  });
};

const runCheckedGitStep = async (options: {
  args: readonly string[];
  cwd: string;
  gitEnv: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  forceKillSignal?: AbortSignal;
  redactor: SecretRedactor;
  interruptedMessage: string;
  failedMessage: string;
}): Promise<
  | { ok: true; stdout: string }
  | { ok: false; kind: "interrupted"; message: string }
  | { ok: false; kind: "failed"; message: string; excerpt?: string }
> => {
  const result = await runGit({
    args: options.args,
    cwd: options.cwd,
    env: options.gitEnv,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    forceKillSignal: options.forceKillSignal,
  });

  if (
    result.status === "interrupted" ||
    isAnySignalAborted(options.signal, options.forceKillSignal)
  ) {
    return {
      ok: false,
      kind: "interrupted",
      message: options.interruptedMessage,
    };
  }

  if (result.status !== "exited" || result.exitCode !== 0) {
    return {
      ok: false,
      kind: "failed",
      message: options.failedMessage,
      excerpt: formatGitFailureExcerpt(result, options.redactor),
    };
  }

  return { ok: true, stdout: result.stdout };
};

const formatSetupCommandFailureMessage = (
  setupResult: Extract<CommandExecutionResult, { ok: false }>
): string => {
  if (setupResult.status === "timed_out") {
    return `Workspace setup command timed out after ${setupResult.timeoutSeconds}s.`;
  }

  if (setupResult.status === "error") {
    return `Workspace setup command failed (${setupResult.errorMessage}).`;
  }

  if (setupResult.status === "failed") {
    const detail =
      setupResult.exitCode === null
        ? `terminated by signal ${setupResult.signal ?? "unknown"}`
        : `exited with code ${setupResult.exitCode}`;

    return `Workspace setup command failed (${detail}).`;
  }

  return "Workspace setup command was interrupted.";
};

const runWorktreeSetupCommand = async (options: {
  worktreeConfig: WorkspaceWorktree;
  worktreePath: string;
  worktreeEnv: NodeJS.ProcessEnv;
  auth: ResolvedGitHubAuth;
  signal?: AbortSignal;
  forceKillSignal?: AbortSignal;
  redactor: SecretRedactor;
  runCommandProcess?: ShellCommandProcessRunner;
}): Promise<
  | { ok: true }
  | { ok: false; kind: "interrupted"; message: string }
  | { ok: false; kind: "failed"; message: string; excerpt?: string }
> => {
  if (options.worktreeConfig.setup.mode !== "command") {
    return { ok: true };
  }

  const setupResult = await runShellCommand({
    command: options.worktreeConfig.setup.command,
    cwd: options.worktreePath,
    auth: options.auth,
    timeoutSeconds: options.worktreeConfig.setup.timeoutSeconds,
    env: options.worktreeEnv,
    signal: options.signal,
    forceKillSignal: options.forceKillSignal,
    redactor: options.redactor,
    runProcess: options.runCommandProcess,
  });

  if (setupResult.ok) {
    return { ok: true };
  }

  if (setupResult.status === "interrupted") {
    return {
      ok: false,
      kind: "interrupted",
      message: "Workspace setup command was interrupted.",
    };
  }

  return {
    ok: false,
    kind: "failed",
    message: formatSetupCommandFailureMessage(setupResult),
    excerpt: formatCommandFailureExcerpt(setupResult),
  };
};

const parsePorcelainStatusPaths = (stdout: string): string[] => {
  const paths: string[] = [];

  for (const line of stdout.split(LINE_SPLIT_PATTERN)) {
    if (line.length <= GIT_PORCELAIN_STATUS_PREFIX_LENGTH) {
      continue;
    }

    const rawPath = line.slice(GIT_PORCELAIN_STATUS_PREFIX_LENGTH).trim();

    if (rawPath.length > 0) {
      paths.push(rawPath);
    }
  }

  return paths;
};

const formatShadowedPathsSummary = (paths: readonly string[]): string => {
  if (paths.length <= MAX_SHADOWING_NOTICE_PATHS) {
    return paths.join(", ");
  }

  const shown = paths.slice(0, MAX_SHADOWING_NOTICE_PATHS).join(", ");
  const remaining = paths.length - MAX_SHADOWING_NOTICE_PATHS;

  return `${shown}, and ${remaining} more`;
};

const maybeWarnMainRepoCustomizationShadowing = async (
  ctx: Pick<
    WorktreeLifecycleContext,
    "projectRoot" | "baseBranch" | "gitEnv" | "redactor" | "onNotice"
  >,
  options: {
    checkMainRepoCustomizationShadowing?: boolean;
    signal?: AbortSignal;
    forceKillSignal?: AbortSignal;
  }
): Promise<void> => {
  if (options.checkMainRepoCustomizationShadowing !== true) {
    return;
  }

  const diverged = new Set<string>();

  const statusResult = await runGit({
    args: [
      "status",
      "--porcelain",
      "--ignored=matching",
      "--",
      ...AGY_CUSTOMIZATION_PATHS,
    ],
    cwd: ctx.projectRoot,
    env: ctx.gitEnv,
    signal: options.signal,
    forceKillSignal: options.forceKillSignal,
  });

  if (statusResult.status === "exited" && statusResult.exitCode === 0) {
    for (const entry of parsePorcelainStatusPaths(statusResult.stdout)) {
      diverged.add(entry);
    }
  }

  if (isAnySignalAborted(options.signal, options.forceKillSignal)) {
    return;
  }

  const diffResult = await runGit({
    args: [
      "diff",
      "--name-only",
      `origin/${ctx.baseBranch}`,
      "--",
      ...AGY_CUSTOMIZATION_PATHS,
    ],
    cwd: ctx.projectRoot,
    env: ctx.gitEnv,
    signal: options.signal,
    forceKillSignal: options.forceKillSignal,
  });

  if (diffResult.status === "exited" && diffResult.exitCode === 0) {
    for (const line of diffResult.stdout.split(LINE_SPLIT_PATTERN)) {
      const trimmed = line.trim();

      if (trimmed.length > 0) {
        diverged.add(trimmed);
      }
    }
  }

  if (diverged.size === 0) {
    return;
  }

  const sortedPaths = [...diverged].toSorted();

  ctx.onNotice(
    ctx.redactor.redact(
      `Notice: Main checkout has customization differences from origin/${ctx.baseBranch} (${formatShadowedPathsSummary(sortedPaths)}). During permissions: "auto" turns in worktree mode, agy 1.6.5 --add-dir upward traversal will shadow worktree copies with the main checkout's files.`
    )
  );
};

export const provisionWorktree = async (
  options: ProvisionWorktreeOptions
): Promise<ProvisionWorktreeResult> => {
  if (isAnySignalAborted(options.signal, options.forceKillSignal)) {
    return {
      ok: false,
      kind: "interrupted",
      message: "Worktree provisioning was interrupted.",
    };
  }

  const gitEnv = buildGitHubChildEnv(options.auth, options.env);
  const resolvedBase = await resolveConfiguredBaseBranch(options, gitEnv);

  if (!resolvedBase.ok) {
    return {
      ok: false,
      kind: "interrupted",
      message: "Worktree provisioning was interrupted.",
    };
  }

  const { baseBranch } = resolvedBase;

  const fetchStep = await runCheckedGitStep({
    args: ["fetch", "origin", baseBranch],
    cwd: options.projectRoot,
    gitEnv,
    timeoutMs: GIT_FETCH_TIMEOUT_MS,
    signal: options.signal,
    forceKillSignal: options.forceKillSignal,
    redactor: options.redactor,
    interruptedMessage: `Worktree provisioning was interrupted while fetching origin/${baseBranch}.`,
    failedMessage: `Failed to fetch \`origin/${baseBranch}\` before creating worktree.`,
  });

  if (!fetchStep.ok) {
    return fetchStep;
  }

  const pruneStep = await runCheckedGitStep({
    args: ["worktree", "prune"],
    cwd: options.projectRoot,
    gitEnv,
    signal: options.signal,
    forceKillSignal: options.forceKillSignal,
    redactor: options.redactor,
    interruptedMessage:
      "Worktree provisioning was interrupted while pruning worktrees.",
    failedMessage:
      "Failed to run `git worktree prune` before creating worktree.",
  });

  if (!pruneStep.ok) {
    return pruneStep;
  }

  const repoDir = await ensureWorktreeParentDirs({
    owner: options.originRepo.owner,
    repo: options.originRepo.repo,
    env: options.env,
    homeDir: options.homeDir,
  });

  const targetWorktreePath = path.join(
    repoDir,
    sanitizePathSegment(options.runSlug)
  );

  const addStep = await runCheckedGitStep({
    args: [
      "worktree",
      "add",
      "--detach",
      targetWorktreePath,
      `origin/${baseBranch}`,
    ],
    cwd: options.projectRoot,
    gitEnv,
    signal: options.signal,
    forceKillSignal: options.forceKillSignal,
    redactor: options.redactor,
    interruptedMessage:
      "Worktree provisioning was interrupted while creating worktree.",
    failedMessage: `Failed to create detached worktree at \`origin/${baseBranch}\`.`,
  });

  if (!addStep.ok) {
    return addStep;
  }

  const worktreePath = await realpath(targetWorktreePath);

  const removalCtx: WorktreeRemovalContext = {
    projectRoot: options.projectRoot,
    worktreePath,
    gitEnv,
    redactor: options.redactor,
    onNotice: options.onNotice,
  };

  const rollback = createProvisioningRollback(removalCtx, options.keepWorktree);

  const commonDirStep = await runCheckedGitStep({
    args: ["rev-parse", "--git-common-dir"],
    cwd: worktreePath,
    gitEnv,
    signal: options.signal,
    forceKillSignal: options.forceKillSignal,
    redactor: options.redactor,
    interruptedMessage:
      "Worktree provisioning was interrupted while resolving git common directory.",
    failedMessage: "Failed to resolve git common directory for worktree.",
  });

  if (!commonDirStep.ok) {
    await rollback();

    return commonDirStep;
  }

  const rawCommonDir = commonDirStep.stdout.trim();

  if (rawCommonDir.length === 0) {
    await rollback();

    return {
      ok: false,
      kind: "failed",
      message: "Failed to resolve git common directory for worktree.",
    };
  }

  const gitCommonDir = await realpath(path.resolve(worktreePath, rawCommonDir));

  const lifecycleCtx: WorktreeLifecycleContext = {
    ...removalCtx,
    baseBranch,
    gitCommonDir,
  };

  const copyResult = await copyWorkspaceFiles({
    projectRoot: options.projectRoot,
    worktreePath,
    copyFiles: options.worktreeConfig.copyFiles,
    onNotice: options.onNotice,
  });

  if (!copyResult.ok) {
    await rollback();

    return {
      ok: false,
      kind: "failed",
      message: copyResult.message,
    };
  }

  const worktreeEnv: NodeJS.ProcessEnv = {
    ...options.env,
    [HOPPER_WORKSPACE_MODE_ENV]: "worktree",
    [HOPPER_BASE_BRANCH_ENV]: baseBranch,
  };

  const setupStep = await runWorktreeSetupCommand({
    worktreeConfig: options.worktreeConfig,
    worktreePath,
    worktreeEnv,
    auth: options.auth,
    signal: options.signal,
    forceKillSignal: options.forceKillSignal,
    redactor: options.redactor,
    runCommandProcess: options.runCommandProcess,
  });

  if (!setupStep.ok) {
    await rollback();

    return setupStep;
  }

  const finalize = createWorktreeFinalizer(lifecycleCtx, {
    keepWorktree: options.keepWorktree,
    cleanup: options.worktreeConfig.cleanup,
  });

  await maybeWarnMainRepoCustomizationShadowing(lifecycleCtx, options);

  return {
    ok: true,
    worktree: {
      worktreePath,
      baseBranch,
      gitCommonDir,
      env: worktreeEnv,
      finalize,
    },
  };
};

export const attachWorktree = async (
  options: AttachWorktreeOptions
): Promise<ProvisionWorktreeResult> => {
  if (isAnySignalAborted(options.signal, options.forceKillSignal)) {
    return {
      ok: false,
      kind: "interrupted",
      message: "Worktree attachment was interrupted.",
    };
  }

  let realWorktreePath: string;

  try {
    realWorktreePath = await realpath(options.worktreePath);
    const stats = await lstat(realWorktreePath);

    if (!stats.isDirectory()) {
      return {
        ok: false,
        kind: "failed",
        message: `Preserved worktree path ${options.worktreePath} is not a directory. Start a fresh Run without --resume.`,
      };
    }
  } catch (error) {
    const code = error instanceof Error ? getErrnoCodeFromError(error) : null;

    if (code === "ENOENT") {
      return {
        ok: false,
        kind: "failed",
        message: `Preserved worktree at ${options.worktreePath} no longer exists. Start a fresh Run without --resume.`,
      };
    }

    const detail = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      kind: "failed",
      message: `Failed to inspect preserved worktree at ${options.worktreePath}: ${detail}`,
    };
  }

  const realProjectRoot = await realpath(options.projectRoot);

  if (realWorktreePath === realProjectRoot) {
    return {
      ok: false,
      kind: "failed",
      message: `Preserved worktree path ${options.worktreePath} points to the main repository checkout rather than a linked worktree.`,
    };
  }

  const gitEnv = buildGitHubChildEnv(options.auth, options.env);

  const insideCheck = await runCheckedGitStep({
    args: ["rev-parse", "--is-inside-work-tree"],
    cwd: realWorktreePath,
    gitEnv,
    signal: options.signal,
    forceKillSignal: options.forceKillSignal,
    redactor: options.redactor,
    interruptedMessage:
      "Worktree attachment was interrupted while validating worktree.",
    failedMessage: `Preserved worktree at ${options.worktreePath} is not a valid git worktree. Start a fresh Run without --resume.`,
  });

  if (!insideCheck.ok) {
    return insideCheck;
  }

  if (insideCheck.stdout.trim() !== "true") {
    return {
      ok: false,
      kind: "failed",
      message: `Preserved worktree at ${options.worktreePath} is not a valid git worktree. Start a fresh Run without --resume.`,
    };
  }

  const worktreeCommonDirStep = await runCheckedGitStep({
    args: ["rev-parse", "--git-common-dir"],
    cwd: realWorktreePath,
    gitEnv,
    signal: options.signal,
    forceKillSignal: options.forceKillSignal,
    redactor: options.redactor,
    interruptedMessage:
      "Worktree attachment was interrupted while resolving git common directory.",
    failedMessage: `Failed to resolve git common directory for preserved worktree at ${options.worktreePath}.`,
  });

  if (!worktreeCommonDirStep.ok) {
    return worktreeCommonDirStep;
  }

  const projectCommonDirStep = await runCheckedGitStep({
    args: ["rev-parse", "--git-common-dir"],
    cwd: realProjectRoot,
    gitEnv,
    signal: options.signal,
    forceKillSignal: options.forceKillSignal,
    redactor: options.redactor,
    interruptedMessage:
      "Worktree attachment was interrupted while resolving repository git common directory.",
    failedMessage:
      "Failed to resolve git common directory for the main repository.",
  });

  if (!projectCommonDirStep.ok) {
    return projectCommonDirStep;
  }

  const rawWorktreeCommonDir = worktreeCommonDirStep.stdout.trim();
  const rawProjectCommonDir = projectCommonDirStep.stdout.trim();

  if (rawWorktreeCommonDir.length === 0 || rawProjectCommonDir.length === 0) {
    return {
      ok: false,
      kind: "failed",
      message: `Failed to validate repository ownership for preserved worktree at ${options.worktreePath}.`,
    };
  }

  const gitCommonDir = await realpath(
    path.resolve(realWorktreePath, rawWorktreeCommonDir)
  );

  const projectGitCommonDir = await realpath(
    path.resolve(realProjectRoot, rawProjectCommonDir)
  );

  if (gitCommonDir !== projectGitCommonDir) {
    return {
      ok: false,
      kind: "failed",
      message: `Preserved worktree at ${options.worktreePath} does not belong to this repository (${options.projectRoot}).`,
    };
  }

  let baseBranch: string;

  if (options.baseBranch !== null && options.baseBranch.trim().length > 0) {
    baseBranch = options.baseBranch.trim();
  } else {
    const resolvedBase = await resolveConfiguredBaseBranch(options, gitEnv);

    if (!resolvedBase.ok) {
      return {
        ok: false,
        kind: "interrupted",
        message: "Worktree attachment was interrupted.",
      };
    }

    ({ baseBranch } = resolvedBase);
  }

  const worktreeEnv: NodeJS.ProcessEnv = {
    ...options.env,
    [HOPPER_WORKSPACE_MODE_ENV]: "worktree",
    [HOPPER_BASE_BRANCH_ENV]: baseBranch,
  };

  const lifecycleCtx: WorktreeLifecycleContext = {
    projectRoot: options.projectRoot,
    worktreePath: realWorktreePath,
    baseBranch,
    gitCommonDir,
    gitEnv,
    redactor: options.redactor,
    onNotice: options.onNotice,
  };

  const finalize = createWorktreeFinalizer(lifecycleCtx, {
    keepWorktree: options.keepWorktree,
    cleanup: options.worktreeConfig.cleanup,
  });

  await maybeWarnMainRepoCustomizationShadowing(lifecycleCtx, options);

  return {
    ok: true,
    worktree: {
      worktreePath: realWorktreePath,
      baseBranch,
      gitCommonDir,
      env: worktreeEnv,
      finalize,
    },
  };
};
