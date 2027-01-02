#!/usr/bin/env bun
import { rmSync } from "node:fs";
import path from "node:path";

const DEFAULT_BASE_BRANCH = "main";
const WEB_APP_PREFIX = "apps/web/";
const LEADING_DOT_SLASH = /^\.\//u;
const LINE_BREAK = /\r?\n/u;
const WEB_TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/iu;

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

export type WebVerifyGateDecision =
  | {
      action: "verify";
      reason: "matched-paths";
      baseRef: string;
      matchedPaths: string[];
    }
  | { action: "verify"; reason: "git-error"; error: string }
  | { action: "skip"; baseRef: string };

export type WebVerifyGateResult =
  | { status: "skipped"; baseRef: string; exitCode: 0 }
  | {
      status: "verify-required";
      decision: Extract<WebVerifyGateDecision, { action: "verify" }>;
      exitCode: 1;
    };

export interface RunWebVerifyGateOptions {
  env: Readonly<Record<string, string | undefined>>;
  runGit: RunGitCommand;
  log: (message: string) => void;
  warn: (message: string) => void;
}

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

const isWebVerifyPath = (filePath: string): boolean => {
  const normalized = normalizePath(filePath);

  return (
    normalized.startsWith(WEB_APP_PREFIX) &&
    !WEB_TEST_FILE_PATTERN.test(normalized)
  );
};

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

export const getMatchingWebVerifyPaths = (
  changedPaths: readonly string[]
): string[] => changedPaths.filter((filePath) => isWebVerifyPath(filePath));

export const shouldRunWebVerify = (changedPaths: readonly string[]): boolean =>
  changedPaths.some((filePath) => isWebVerifyPath(filePath));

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

type ChangedPathsMatchResult =
  | { status: "matched"; baseRef: string; matchedPaths: string[] }
  | { status: "none"; baseRef: string }
  | { status: "git-error"; error: string };

const evaluateChangedPaths = ({
  env,
  runGit,
  getMatchingPaths,
}: {
  env: Readonly<Record<string, string | undefined>>;
  runGit: RunGitCommand;
  getMatchingPaths: (changedPaths: readonly string[]) => string[];
}): ChangedPathsMatchResult => {
  try {
    const baseRef = resolveBaseRef({ env, runGit });
    const changedPaths = collectChangedPaths(baseRef, runGit);
    const matchedPaths = getMatchingPaths(changedPaths);

    if (matchedPaths.length > 0) {
      return { status: "matched", baseRef, matchedPaths };
    }

    return { status: "none", baseRef };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return { status: "git-error", error: message };
  }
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

  const outcome = evaluateChangedPaths({
    env,
    runGit,
    getMatchingPaths: getMatchingWebBuildPaths,
  });

  if (outcome.status === "matched") {
    return {
      action: "run",
      reason: "matched-paths",
      baseRef: outcome.baseRef,
      matchedPaths: outcome.matchedPaths,
    };
  }

  if (outcome.status === "none") {
    return { action: "skip", baseRef: outcome.baseRef };
  }

  return { action: "run", reason: "git-error", error: outcome.error };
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

const decideWebVerifyGate = ({
  env,
  runGit,
}: Pick<RunWebVerifyGateOptions, "env" | "runGit">): WebVerifyGateDecision => {
  const outcome = evaluateChangedPaths({
    env,
    runGit,
    getMatchingPaths: getMatchingWebVerifyPaths,
  });

  if (outcome.status === "matched") {
    return {
      action: "verify",
      reason: "matched-paths",
      baseRef: outcome.baseRef,
      matchedPaths: outcome.matchedPaths,
    };
  }

  if (outcome.status === "none") {
    return { action: "skip", baseRef: outcome.baseRef };
  }

  return { action: "verify", reason: "git-error", error: outcome.error };
};

export const runWebVerifyGate = (
  options: RunWebVerifyGateOptions
): WebVerifyGateResult => {
  const { env, runGit, log, warn } = options;

  const decision = decideWebVerifyGate({ env, runGit });

  if (decision.action === "skip") {
    log(
      `Skipping @hopper/web browser verification: no non-test files under apps/web/ changed relative to ${decision.baseRef}.`
    );

    return { status: "skipped", baseRef: decision.baseRef, exitCode: 0 };
  }

  if (decision.reason === "matched-paths") {
    log(
      `Requiring @hopper/web browser verification (base: ${decision.baseRef}; matched: ${decision.matchedPaths.join(", ")}).`
    );
  } else {
    warn(
      `Warning: failed to determine changed files via git (${decision.error}). Failing open and requiring @hopper/web browser verification.`
    );
  }

  return { status: "verify-required", decision, exitCode: 1 };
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

export type ParsedCheckWebBuildArgs =
  | { ok: true; mode: "build"; force: boolean }
  | { ok: true; mode: "gate-web-verify" }
  | { ok: false; error: string };

const KNOWN_FLAGS = new Set<string>(["--force", "--gate-web-verify"]);

export const parseCheckWebBuildArgs = (
  argv: readonly string[]
): ParsedCheckWebBuildArgs => {
  const args = new Set(argv);
  const unknownArgs = [...args].filter((arg) => !KNOWN_FLAGS.has(arg));

  if (unknownArgs.length > 0) {
    return {
      ok: false,
      error: `Unknown argument(s): ${unknownArgs.join(", ")}`,
    };
  }

  const force = args.has("--force");
  const gateWebVerify = args.has("--gate-web-verify");

  if (force && gateWebVerify) {
    return {
      ok: false,
      error: "--force cannot be combined with --gate-web-verify",
    };
  }

  if (gateWebVerify) {
    return { ok: true, mode: "gate-web-verify" };
  }

  return { ok: true, mode: "build", force };
};

const logMessage = (message: string): void => {
  console.log(message);
};

const warnMessage = (message: string): void => {
  console.warn(message);
};

const main = (): void => {
  const parsed = parseCheckWebBuildArgs(process.argv.slice(2));

  if (!parsed.ok) {
    console.error(parsed.error);
    console.error(
      "Usage: bun scripts/check-web-build.ts [--force | --gate-web-verify]"
    );
    process.exit(1);
  }

  const repoRoot = path.resolve(import.meta.dir, "..");
  const runGit = createGitRunner(repoRoot);

  if (parsed.mode === "gate-web-verify") {
    const result = runWebVerifyGate({
      env: process.env,
      runGit,
      log: logMessage,
      warn: warnMessage,
    });

    if (result.exitCode !== 0) {
      process.exit(result.exitCode);
    }

    return;
  }

  const result = runWebBuildCheck({
    repoRoot,
    force: parsed.force,
    env: process.env,
    runGit,
    removeNextDir: (nextDir) => {
      rmSync(nextDir, { recursive: true, force: true });
    },
    runBuild: createBuildRunner(repoRoot),
    log: logMessage,
    warn: warnMessage,
  });

  if (result.exitCode !== 0) {
    process.exit(result.exitCode);
  }
};

if (import.meta.main) {
  main();
}
