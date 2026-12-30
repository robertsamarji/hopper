import { expect } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { HOPPER_CONFIG_FILENAME } from "../../../core/src/hopper-config-schema.ts";
import type { HopperConfig } from "../../../core/src/hopper-config-schema.ts";
import { createRunStore } from "../../../core/src/run-store.ts";
import type { RunWithSteps } from "../../../core/src/run-store.ts";
import { buildIsolatedCliEnv, runHopperCli } from "./pty-e2e-harness.ts";
import type { TempGitProject } from "./pty-e2e-harness.ts";

export const DEFAULT_LIVE_MODEL = "gemini-4-hydrogen-low";
export const LIVE_ORIGIN_URL = "https://github.com/acme/hopper.git";

const GIT_IDENTITY_ENV = {
  GIT_AUTHOR_NAME: "Hopper Live E2E",
  GIT_AUTHOR_EMAIL: "hopper-live-e2e@example.com",
  GIT_COMMITTER_NAME: "Hopper Live E2E",
  GIT_COMMITTER_EMAIL: "hopper-live-e2e@example.com",
  GIT_TERMINAL_PROMPT: "0",
} as const;

export const resolveLiveModel = (): string => {
  const configured = process.env.HOPPER_LIVE_E2E_MODEL?.trim() ?? "";

  return configured.length > 0 ? configured : DEFAULT_LIVE_MODEL;
};

export const assertLiveAgyReady = (
  env: NodeJS.ProcessEnv,
  prerequisiteHint?: string
): void => {
  const suffix =
    prerequisiteHint === undefined ? "" : `\n\n${prerequisiteHint}`;

  const agyPath = Bun.which("agy", { PATH: env.PATH });

  if (agyPath === null) {
    throw new Error(
      `HOPPER_LIVE_E2E=1 requires \`agy\` to be installed and on PATH, but \`agy\` was not found.${suffix}`
    );
  }

  const authCheck = Bun.spawnSync([agyPath, "login", "--status"], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });

  if (authCheck.exitCode !== 0) {
    const stderrText = authCheck.stderr.toString("utf-8").trim();
    const stdoutText = authCheck.stdout.toString("utf-8").trim();
    let detail = `exit code ${authCheck.exitCode}`;

    if (stderrText.length > 0) {
      detail = stderrText;
    } else if (stdoutText.length > 0) {
      detail = stdoutText;
    }

    throw new Error(
      `HOPPER_LIVE_E2E=1 requires an authenticated \`agy\` CLI (\`agy login --status\` failed: ${detail}).${suffix}`
    );
  }
};

export const assertLiveNpxReady = (
  env: NodeJS.ProcessEnv,
  prerequisiteHint: string
): void => {
  const npxPath = Bun.which("npx", { PATH: env.PATH });

  if (npxPath === null) {
    throw new Error(
      `HOPPER_LIVE_BROWSER_E2E=1 requires \`npx\` on PATH (used by \`agy\` to spawn \`chrome-devtools-mcp\`), but \`npx\` was not found.\n\n${prerequisiteHint}`
    );
  }
};

export const buildLiveCliEnv = (options: {
  baseEnv?: NodeJS.ProcessEnv;
  ghBinDir: string;
  project: Pick<
    TempGitProject,
    "xdgStateHome" | "xdgConfigHome" | "xdgDataHome" | "xdgCacheHome"
  >;
}): NodeJS.ProcessEnv =>
  buildIsolatedCliEnv({
    baseEnv: options.baseEnv ?? process.env,
    prependPathDirs: [options.ghBinDir],
    xdgStateHome: options.project.xdgStateHome,
    xdgConfigHome: options.project.xdgConfigHome,
    xdgDataHome: options.project.xdgDataHome,
    xdgCacheHome: options.project.xdgCacheHome,
  });

export const writeRepoFiles = (
  repoDir: string,
  files: Readonly<Record<string, string>>
): void => {
  for (const [relativePath, content] of Object.entries(files)) {
    const targetPath = path.join(repoDir, relativePath);
    mkdirSync(path.dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, content, "utf-8");
  }
};

const runGitSync = (cwd: string, args: readonly string[]): void => {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, ...GIT_IDENTITY_ENV },
    stdout: "pipe",
    stderr: "pipe",
  });

  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString("utf-8").trim();
    const stdout = result.stdout.toString("utf-8").trim();

    throw new Error(
      `git ${args.join(" ")} failed in ${cwd} (exit ${result.exitCode}): ${stderr || stdout}`
    );
  }
};

export interface TempWorktreeGitProject extends TempGitProject {
  bareOriginDir: string;
}

export const createTempWorktreeGitProject = (options: {
  config: HopperConfig;
  files?: Readonly<Record<string, string>>;
  prefix?: string;
}): TempWorktreeGitProject => {
  const rootDir = realpathSync(
    mkdtempSync(
      path.join(os.tmpdir(), options.prefix ?? "hopper-live-worktree-")
    )
  );

  const bareOriginDir = path.join(rootDir, "origin.git");
  const projectDir = path.join(rootDir, "repo");
  const xdgStateHome = path.join(rootDir, "state");
  const xdgConfigHome = path.join(rootDir, "config");
  const xdgDataHome = path.join(rootDir, "data");
  const xdgCacheHome = path.join(rootDir, "cache");
  const homeDir = path.join(rootDir, "home");

  mkdirSync(bareOriginDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(xdgStateHome, { recursive: true });
  mkdirSync(xdgConfigHome, { recursive: true });
  mkdirSync(xdgDataHome, { recursive: true });
  mkdirSync(xdgCacheHome, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  runGitSync(bareOriginDir, ["init", "--bare", "-b", "main"]);
  runGitSync(projectDir, ["init", "-q", "-b", "main"]);
  runGitSync(projectDir, ["remote", "add", "origin", LIVE_ORIGIN_URL]);
  runGitSync(projectDir, [
    "config",
    `url.${bareOriginDir}.insteadOf`,
    LIVE_ORIGIN_URL,
  ]);

  writeFileSync(
    path.join(projectDir, HOPPER_CONFIG_FILENAME),
    JSON.stringify(options.config, null, 2),
    "utf-8"
  );

  if (options.files !== undefined) {
    writeRepoFiles(projectDir, options.files);
  }

  runGitSync(projectDir, ["add", "-A"]);
  runGitSync(projectDir, ["commit", "-q", "-m", "initial live e2e fixture"]);
  runGitSync(projectDir, ["push", "-q", "-u", "origin", "main"]);
  runGitSync(bareOriginDir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  runGitSync(projectDir, [
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
  ]);

  return {
    rootDir,
    bareOriginDir,
    projectDir,
    xdgStateHome,
    xdgConfigHome,
    xdgDataHome,
    xdgCacheHome,
    homeDir,
    runsDbPath: path.join(xdgStateHome, "hopper", "runs.db"),
    cleanup: (): void => {
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
};

export const readLatestRunAndVerifyShowJson = async (options: {
  projectDir: string;
  runsDbPath: string;
  env: NodeJS.ProcessEnv;
  expectedRunCount?: number;
}): Promise<RunWithSteps> => {
  const store = createRunStore({ dbPath: options.runsDbPath });
  let runId = "";
  let savedRun: RunWithSteps | null = null;

  try {
    const runs = store.listRuns();

    if (options.expectedRunCount === undefined) {
      expect(runs.length).toBeGreaterThanOrEqual(1);
    } else {
      expect(runs).toHaveLength(options.expectedRunCount);
    }

    runId = runs[0]?.id ?? "";
    savedRun = store.getRun(runId);
  } finally {
    store.close();
  }

  expect(runId.length).toBeGreaterThan(0);
  expect(savedRun).not.toBeNull();

  const showCli = await runHopperCli({
    args: ["runs", "show", runId, "--format", "json"],
    cwd: options.projectDir,
    env: options.env,
  });

  expect(showCli.exitCode).toBe(0);
  expect(JSON.parse(showCli.stdout)).toEqual(savedRun);

  if (savedRun === null) {
    throw new Error(`Expected run ${runId} to exist in Run Store.`);
  }

  return savedRun;
};

export const assertSinglePromptRunSucceeded = async (options: {
  projectDir: string;
  runsDbPath: string;
  env: NodeJS.ProcessEnv;
  expectedSlashCommands: readonly string[];
  expectedWorkspaceMode: "in-place" | "worktree";
  expectedSentinel: string;
}): Promise<void> => {
  const savedRun = await readLatestRunAndVerifyShowJson({
    projectDir: options.projectDir,
    runsDbPath: options.runsDbPath,
    env: options.env,
    expectedRunCount: 1,
  });

  expect(savedRun.status).toBe("succeeded");
  expect(savedRun.workspaceMode).toBe(options.expectedWorkspaceMode);

  const step1 = savedRun.steps[0]?.detail;
  expect(step1?.stepType).toBe("prompt");

  if (step1?.stepType === "prompt") {
    expect(step1.slashCommands).toEqual([...options.expectedSlashCommands]);
    expect(step1.failure).toBeNull();
    expect(step1.response?.text ?? "").toContain(options.expectedSentinel);
  }
};
