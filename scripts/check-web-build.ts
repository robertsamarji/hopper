#!/usr/bin/env bun
import { rmSync } from "node:fs";
import path from "node:path";

const DEFAULT_BASE_BRANCH = "main";
const WEB_APP_PREFIX = "apps/web/";
const LEADING_DOT_SLASH = /^\.\//u;
const LINE_BREAK = /\r?\n/u;

const EXACT_TRIGGER_PATHS = new Set<string>([
  "package.json",
  "bun.lock",
  "tsconfig.base.json",
  "turbo.json",
  "packages/core/src/hopper-config.ts",
  "packages/core/src/hopper-config-schema.ts",
]);

export interface GitCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type RunGitCommand = (args: readonly string[]) => GitCommandResult;

export interface ResolveBaseRefOptions {
  env: Readonly<Record<string, string | undefined>>;
  runGit: RunGitCommand;
}

export type WebBuildDecision =
  | { action: "run"; reason: "force" }
  | {
      action: "run";
      reason: "matched-paths";
      baseRef: string;
      matchedPaths: string[];
    }
  | { action: "run"; reason: "git-error"; error: string }
  | { action: "skip"; baseRef: string };

export type WebBuildCheckResult =
  | { status: "skipped"; baseRef: string; exitCode: 0 }
  | {
      status: "built";
      decision: Extract<WebBuildDecision, { action: "run" }>;
      exitCode: number;
    };

export interface RunWebBuildCheckOptions {
  repoRoot: string;
  force: boolean;
  env: Readonly<Record<string, string | undefined>>;
  runGit: RunGitCommand;
  removeNextDir: (nextDir: string) => void;
  runBuild: () => number;
  log: (message: string) => void;
  warn: (message: string) => void;
}

const normalizePath = (filePath: string): string =>
  filePath.replaceAll("\\", "/").replace(LEADING_DOT_SLASH, "");

const isWebBuildTriggerPath = (filePath: string): boolean => {
  const normalized = normalizePath(filePath);

  return (
    normalized.startsWith(WEB_APP_PREFIX) || EXACT_TRIGGER_PATHS.has(normalized)
  );
};

export const getMatchingWebBuildPaths = (
  changedPaths: readonly string[]
): string[] =>
  changedPaths.filter((filePath) => isWebBuildTriggerPath(filePath));

export const shouldRunWebBuild = (changedPaths: readonly string[]): boolean =>
  changedPaths.some((filePath) => isWebBuildTriggerPath(filePath));

export const resolveBaseRef = ({
  env,
  runGit,
}: ResolveBaseRefOptions): string => {
  const configuredBase = env.HOPPER_BASE_BRANCH?.trim();

  const baseBranch =
    configuredBase !== undefined && configuredBase.length > 0
      ? configuredBase
      : DEFAULT_BASE_BRANCH;

  const remoteTrackingRef = `refs/remotes/origin/${baseBranch}`;
  const probe = runGit(["rev-parse", "--verify", "--quiet", remoteTrackingRef]);

  if (probe.exitCode === 0) {
    return `origin/${baseBranch}`;
  }

  return baseBranch;
};

const parsePathLines = (stdout: string): string[] => {
  const paths: string[] = [];

  for (const rawLine of stdout.split(LINE_BREAK)) {
    const trimmed = rawLine.trim();

    if (trimmed.length > 0) {
      paths.push(trimmed);
    }
  }

  return paths;
};

const formatGitFailure = (
  args: readonly string[],
  result: GitCommandResult
): string => {
  const detail = result.stderr.trim();
  const command = `git ${args.join(" ")}`;

  if (detail.length > 0) {
    return `${command} exited with code ${result.exitCode}: ${detail}`;
  }

  return `${command} exited with code ${result.exitCode}`;
};

const collectChangedPaths = (
  baseRef: string,
  runGit: RunGitCommand
): string[] => {
  const commands: readonly (readonly string[])[] = [
    ["diff", "--name-only", `${baseRef}...HEAD`],
    ["diff", "--name-only", "HEAD"],
    ["ls-files", "--others", "--exclude-standard"],
  ];

  const uniquePaths = new Set<string>();

  for (const args of commands) {
    const result = runGit(args);

    if (result.exitCode !== 0) {
      throw new Error(formatGitFailure(args, result));
    }

    for (const filePath of parsePathLines(result.stdout)) {
      uniquePaths.add(filePath);
    }
  }

  return [...uniquePaths];
};

const decideWebBuild = ({
  force,
  env,
  runGit,
}: Pick<
  RunWebBuildCheckOptions,
  "force" | "env" | "runGit"
>): WebBuildDecision => {
  if (force) {
    return { action: "run", reason: "force" };
  }

  try {
    const baseRef = resolveBaseRef({ env, runGit });
    const changedPaths = collectChangedPaths(baseRef, runGit);
    const matchedPaths = getMatchingWebBuildPaths(changedPaths);

    if (matchedPaths.length > 0) {
      return {
        action: "run",
        reason: "matched-paths",
        baseRef,
        matchedPaths,
      };
    }

    return { action: "skip", baseRef };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return { action: "run", reason: "git-error", error: message };
  }
};

export const runWebBuildCheck = (
  options: RunWebBuildCheckOptions
): WebBuildCheckResult => {
  const { repoRoot, force, env, runGit, removeNextDir, runBuild, log, warn } =
    options;

  const decision = decideWebBuild({ force, env, runGit });

  if (decision.action === "skip") {
    log(
      `Skipping @hopper/web build: no web-relevant files changed relative to ${decision.baseRef}.`
    );

    return { status: "skipped", baseRef: decision.baseRef, exitCode: 0 };
  }

  if (decision.reason === "force") {
    log("Running clean @hopper/web build (--force).");
  } else if (decision.reason === "matched-paths") {
    log(
      `Running clean @hopper/web build (base: ${decision.baseRef}; matched: ${decision.matchedPaths.join(", ")}).`
    );
  } else {
    warn(
      `Warning: failed to determine changed files via git (${decision.error}). Failing open and running clean @hopper/web build.`
    );
  }

  const nextDir = path.join(repoRoot, "apps", "web", ".next");
  removeNextDir(nextDir);

  const exitCode = runBuild();

  return { status: "built", decision, exitCode };
};

const createGitRunner =
  (repoRoot: string): RunGitCommand =>
  (args) => {
    const proc = Bun.spawnSync(["git", ...args], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    });

    return {
      exitCode: proc.exitCode,
      stdout: proc.stdout.toString("utf-8"),
      stderr: proc.stderr.toString("utf-8"),
    };
  };

const createBuildRunner = (repoRoot: string) => (): number => {
  const proc = Bun.spawnSync(["bun", "--filter", "@hopper/web", "build"], {
    cwd: repoRoot,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });

  return proc.exitCode;
};

const main = (): void => {
  const args = new Set(process.argv.slice(2));
  const force = args.has("--force");
  const unknownArgs = [...args].filter((arg) => arg !== "--force");

  if (unknownArgs.length > 0) {
    console.error(`Unknown argument(s): ${unknownArgs.join(", ")}`);
    console.error("Usage: bun scripts/check-web-build.ts [--force]");
    process.exit(1);
  }

  const repoRoot = path.resolve(import.meta.dir, "..");

  const result = runWebBuildCheck({
    repoRoot,
    force,
    env: process.env,
    runGit: createGitRunner(repoRoot),
    removeNextDir: (nextDir) => {
      rmSync(nextDir, { recursive: true, force: true });
    },
    runBuild: createBuildRunner(repoRoot),
    log: (message) => {
      console.log(message);
    },
    warn: (message) => {
      console.warn(message);
    },
  });

  if (result.exitCode !== 0) {
    process.exit(result.exitCode);
  }
};

if (import.meta.main) {
  main();
}
