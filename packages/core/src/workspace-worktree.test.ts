import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { createAgyTurnTransport } from "./agy-turn-transport.ts";
import { defaultShellCommandProcessRunner } from "./command-runner.ts";
import type { ShellCommandProcessRunner } from "./command-runner.ts";
import type { OpenRepositoryIssue } from "./flow-filter.ts";
import { executeFlow } from "./flow.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import { HOPPER_CONFIG_VERSION } from "./hopper-config-schema.ts";
import type {
  HopperConfig,
  WorkspaceWorktree,
} from "./hopper-config-schema.ts";
import { executeIssue } from "./issue.ts";
import { createRunStore } from "./run-store.ts";
import { createFakeAgyHarness } from "./testing/fake-agy-harness.ts";
import type { FakeAgyHarness } from "./testing/fake-agy-harness.ts";
import { createFakeAgyReadiness } from "./testing/fake-agy-readiness.ts";
import { createFakeAgyTurnTransport } from "./testing/fake-agy-transport.ts";
import { createFakeRunHost } from "./testing/fake-run-host.ts";
import { WORKTREE_INTEGRATION_TEST_TIMEOUT_MS } from "./testing/worktree-test-timeouts.ts";
import { resolveWorktreesRootDir } from "./workspace.ts";

const TEST_REPO = { owner: "acme", repo: "widgets" } as const;

const TEST_AUTH: ResolvedGitHubAuth = {
  kind: "token",
  token: "ghp_test",
  source: "gh-token-env",
};

const tempDirs: string[] = [];
const activeHarnesses: FakeAgyHarness[] = [];

const ABORT_ON_START_DELAY_MS = 50;

const createAbortOnStartCommandRunner =
  (abortController: AbortController): ShellCommandProcessRunner =>
  async (...args) => {
    const timer = setTimeout(() => {
      abortController.abort();
    }, ABORT_ON_START_DELAY_MS);

    try {
      return await defaultShellCommandProcessRunner(...args);
    } finally {
      clearTimeout(timer);
    }
  };

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);

  return realpathSync(dir);
};

afterEach(() => {
  while (activeHarnesses.length > 0) {
    activeHarnesses.pop()?.cleanup();
  }

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();

    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const runGitSync = (cwd: string, args: readonly string[]): string => {
  const result = spawnSync("git", [...args], {
    cwd,
    encoding: "utf-8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Hopper Test",
      GIT_AUTHOR_EMAIL: "hopper-test@example.com",
      GIT_COMMITTER_NAME: "Hopper Test",
      GIT_COMMITTER_EMAIL: "hopper-test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  });

  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed in ${cwd} (status ${String(result.status)}):\n${result.stderr}\n${result.stdout}`
    );
  }

  return result.stdout.trim();
};

interface GitFixture {
  rootDir: string;
  bareOriginDir: string;
  cloneDir: string;
  xdgStateHome: string;
  gitCommonDir: string;
  initialCommit: string;
}

const createGitRepoFixture = (
  options: { defaultBranch?: string } = {}
): GitFixture => {
  const defaultBranch = options.defaultBranch ?? "main";
  const rootDir = makeTempDir("hopper-worktree-fixture-");
  const bareOriginDir = path.join(rootDir, "origin.git");
  const seedDir = path.join(rootDir, "seed");
  const cloneDir = path.join(rootDir, "repo");
  const xdgStateHome = path.join(rootDir, "xdg-state");

  mkdirSync(bareOriginDir, { recursive: true });
  mkdirSync(seedDir, { recursive: true });

  runGitSync(bareOriginDir, ["init", "--bare", "-b", defaultBranch]);
  runGitSync(seedDir, ["init", "-b", defaultBranch]);
  writeFileSync(path.join(seedDir, "README.md"), `# ${defaultBranch}\n`);
  runGitSync(seedDir, ["add", "README.md"]);
  runGitSync(seedDir, ["commit", "-m", "initial commit"]);
  runGitSync(seedDir, ["remote", "add", "origin", bareOriginDir]);
  runGitSync(seedDir, ["push", "-u", "origin", defaultBranch]);
  runGitSync(bareOriginDir, [
    "symbolic-ref",
    "HEAD",
    `refs/heads/${defaultBranch}`,
  ]);

  runGitSync(rootDir, ["clone", bareOriginDir, cloneDir]);
  const canonicalCloneDir = realpathSync(cloneDir);
  const initialCommit = runGitSync(canonicalCloneDir, ["rev-parse", "HEAD"]);
  const gitCommonDir = realpathSync(path.join(canonicalCloneDir, ".git"));

  return {
    rootDir,
    bareOriginDir,
    cloneDir: canonicalCloneDir,
    xdgStateHome,
    gitCommonDir,
    initialCommit,
  };
};

const makeIssueContext = (
  number: number,
  title = `Issue #${number}`
): GitHubIssueContext => ({
  issue: {
    number,
    title,
    url: `https://github.com/${TEST_REPO.owner}/${TEST_REPO.repo}/issues/${number}`,
    state: "OPEN",
    labels: ["ready-for-agent"],
    issueType: "Task",
    subIssuesSummary: { total: 0 },
    issueDependenciesSummary: { blockedBy: 0 },
    openPullRequestCount: 0,
    body: `Body for issue #${number}.`,
    comments: [],
  },
  parent: null,
});

const makeOpenIssue = (number: number): OpenRepositoryIssue => ({
  number,
  title: `Issue #${number}`,
  url: `https://github.com/${TEST_REPO.owner}/${TEST_REPO.repo}/issues/${number}`,
  labels: ["ready-for-agent"],
  issueType: "Task",
  subIssuesSummary: { total: 0 },
  issueDependenciesSummary: { blockedBy: 0 },
  openPullRequestCount: 0,
});

const writeHopperConfig = (
  cloneDir: string,
  workspace: WorkspaceWorktree,
  pipelines: HopperConfig["pipelines"],
  defaultPipeline = Object.keys(pipelines)[0] ?? "implement"
): void => {
  const config: HopperConfig = {
    version: HOPPER_CONFIG_VERSION,
    defaultPipeline,
    workspace,
    flow: {
      includeLabels: { mode: "all" },
      excludeLabels: { mode: "none" },
      skipParentIssues: true,
      skipBlockedIssues: true,
      skipIssuesWithOpenPr: true,
      excludeIssueTypes: { mode: "none" },
    },
    pipelines,
  };

  writeFileSync(
    path.join(cloneDir, "hopper.json"),
    `${JSON.stringify(config, null, 2)}\n`,
    "utf-8"
  );
};

const makeCommandOnlyPipeline = (
  command: string
): HopperConfig["pipelines"] => ({
  implement: {
    conversation: "isolated",
    steps: [
      {
        name: "RunCmd",
        type: "command",
        command,
        timeoutSeconds: 30,
        addToContext: { mode: "basic" },
        onSuccess: { action: "continue" },
        onFail: { action: "stop", outcome: "fail" },
      },
    ],
  },
});

const makeReadyAgyReadiness = () =>
  createFakeAgyReadiness({
    discoverModels: {
      ok: true,
      slugs: new Set(["gemini-4-hydrogen-low"]),
      models: [{ slug: "gemini-4-hydrogen-low", label: "Gemini Hydrogen Low" }],
    },
  }).readiness;

const makeWorktreeConfig = (
  overrides: Partial<Omit<WorkspaceWorktree, "mode">> = {}
): WorkspaceWorktree => ({
  mode: "worktree",
  baseBranch: { mode: "auto" },
  copyFiles: [],
  setup: { mode: "none" },
  cleanup: "on-success",
  requireCleanExit: true,
  ...overrides,
});

const listRepoWorktrees = (xdgStateHome: string): string[] => {
  const repoWorktreesDir = path.join(
    resolveWorktreesRootDir({ env: { XDG_STATE_HOME: xdgStateHome } }),
    `${TEST_REPO.owner}-${TEST_REPO.repo}`
  );

  if (!existsSync(repoWorktreesDir)) {
    return [];
  }

  return readdirSync(repoWorktreesDir);
};

describe("worktree Workspace provisioning, bootstrapping, and isolated Run execution", () => {
  it(
    "provisions a detached-HEAD worktree at origin/main with 0o700 state dirs, passes worktree cwd/env/--add-dir to command + agy turns, records main projectRoot in Run Store, and tears down on completion",
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "main" });

      const harness = createFakeAgyHarness({
        acpTurns: [
          {
            sessionId: "sess-wt-1",
            finalChunks: ["Implemented in worktree."],
          },
        ],
        printTurns: [
          {
            conversationId: "sess-wt-1",
            response: "Summary of worktree turn.",
          },
        ],
      });

      activeHarnesses.push(harness);

      const captureFile = path.join(fixture.rootDir, "step-capture.txt");

      writeHopperConfig(fixture.cloneDir, makeWorktreeConfig(), {
        implement: {
          conversation: "isolated",
          steps: [
            {
              name: "Inspect",
              type: "command",
              command: `printf '%s|%s|%s|%s|%s' "$(pwd)" "$HOPPER_WORKSPACE_MODE" "$HOPPER_BASE_BRANCH" "$(git rev-parse HEAD)" "$(git symbolic-ref -q HEAD || echo DETACHED)" > "${captureFile}"`,
              timeoutSeconds: 30,
              addToContext: { mode: "basic" },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
            {
              name: "Implement",
              type: "prompt",
              model: "gemini-4-hydrogen-low",
              permissions: "auto",
              timeoutSeconds: 30,
              prompt: { source: "inline", text: "Fix #{{issue.number}}" },
              addToContext: {
                mode: "summarize",
                model: "gemini-4-hydrogen-low",
                timeoutSeconds: 30,
              },
            },
          ],
        },
      });

      const store = createRunStore({
        dbPath: path.join(fixture.rootDir, "runs.db"),
      });

      try {
        const fake = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: {
            ...harness.env(),
            HOPPER_BASE_BRANCH: "outer-worktree-base",
            XDG_STATE_HOME: fixture.xdgStateHome,
          },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(42),
              }),
          },
          agy: {
            readiness: makeReadyAgyReadiness(),
            transport: createAgyTurnTransport(),
          },
          shell: {
            runCommandProcess: defaultShellCommandProcessRunner,
          },
          store: { kind: "borrowed", store },
        });

        const result = await executeIssue(["42"], { yes: true }, fake.host);
        expect(result.exitCode).toBe(0);

        // Verify command Step ran in the worktree with env vars and detached HEAD at origin/main
        const [cmdCwd, modeEnv, baseEnv, headSha, refState] = readFileSync(
          captureFile,
          "utf-8"
        ).split("|");

        const expectedWorktreesPrefix = path.join(
          fixture.xdgStateHome,
          "hopper",
          "worktrees",
          `${TEST_REPO.owner}-${TEST_REPO.repo}`
        );

        expect(cmdCwd).toBeDefined();
        expect(realpathSync(path.dirname(cmdCwd ?? ""))).toBe(
          realpathSync(expectedWorktreesPrefix)
        );
        expect(cmdCwd).not.toBe(fixture.cloneDir);
        expect(modeEnv).toBe("worktree");
        expect(baseEnv).toBe("main");
        expect(headSha).toBe(fixture.initialCommit);
        expect(refState).toBe("DETACHED");

        // Verify 0o700 permissions on state and worktrees directories
        const stateDirMode =
          statSync(path.join(fixture.xdgStateHome, "hopper")).mode % 0o1000;

        const worktreesDirMode =
          statSync(path.join(fixture.xdgStateHome, "hopper", "worktrees"))
            .mode % 0o1000;

        const repoDirMode = statSync(expectedWorktreesPrefix).mode % 0o1000;

        expect(stateDirMode).toBe(0o700);
        expect(worktreesDirMode).toBe(0o700);
        expect(repoDirMode).toBe(0o700);

        // Verify agy acp (auto) received worktree cwd and --add-dir <gitCommonDir>,
        // while agy summarize received worktree cwd and omitted --add-dir.
        const invocations = harness
          .readTranscript()
          .filter(
            (entry) =>
              entry.kind === "invocation" &&
              (entry.mode === "acp" || entry.mode === "print")
          );

        expect(invocations).toHaveLength(2);
        const [acpInvocation, summarizeInvocation] = invocations;

        expect(acpInvocation?.mode).toBe("acp");
        expect(acpInvocation?.cwd).toBe(cmdCwd ?? "");
        expect(acpInvocation?.args).toContain("--add-dir");
        expect(acpInvocation?.args).toContain(fixture.gitCommonDir);

        expect(summarizeInvocation?.mode).toBe("print");
        expect(summarizeInvocation?.cwd).toBe(cmdCwd ?? "");
        expect(summarizeInvocation?.args).not.toContain("--add-dir");

        // Verify Run Store recorded main repo root as projectRoot
        const runs = store.listRuns();
        expect(runs).toHaveLength(1);
        expect(runs[0]?.projectRoot).toBe(fixture.cloneDir);
        expect(runs[0]?.status).toBe("succeeded");

        // Verify baseline teardown removed the worktree
        expect(listRepoWorktrees(fixture.xdgStateHome)).toEqual([]);
      } finally {
        store.close();
      }
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "preserves the worktree when --keep-worktree is passed and prints removal hint",
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "main" });

      writeHopperConfig(
        fixture.cloneDir,
        makeWorktreeConfig(),
        makeCommandOnlyPipeline("true")
      );

      const store = createRunStore({
        dbPath: path.join(fixture.rootDir, "runs.db"),
      });

      try {
        const fake = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { ...process.env, XDG_STATE_HOME: fixture.xdgStateHome },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(43),
              }),
          },
          shell: { runCommandProcess: defaultShellCommandProcessRunner },
          store: { kind: "borrowed", store },
        });

        const result = await executeIssue(
          ["43"],
          { yes: true, keepWorktree: true },
          fake.host
        );

        expect(result.exitCode).toBe(0);
        const remaining = listRepoWorktrees(fixture.xdgStateHome);
        expect(remaining).toHaveLength(1);
        expect(
          fake.stderrLines.some((line) => line.includes("git worktree remove"))
        ).toBe(true);
      } finally {
        store.close();
      }
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "resolves non-main default branch (master) from origin/HEAD",
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "master" });
      const captureFile = path.join(fixture.rootDir, "branch-capture.txt");

      writeHopperConfig(
        fixture.cloneDir,
        makeWorktreeConfig(),
        makeCommandOnlyPipeline(
          `printf '%s|%s' "$HOPPER_BASE_BRANCH" "$(cat README.md)" > "${captureFile}"`
        )
      );

      const store = createRunStore({
        dbPath: path.join(fixture.rootDir, "runs.db"),
      });

      try {
        const fake = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { ...process.env, XDG_STATE_HOME: fixture.xdgStateHome },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(1),
              }),
          },
          shell: { runCommandProcess: defaultShellCommandProcessRunner },
          store: { kind: "borrowed", store },
        });

        const result = await executeIssue(["1"], { yes: true }, fake.host);
        expect(result.exitCode).toBe(0);
        expect(readFileSync(captureFile, "utf-8")).toBe("master|# master");
      } finally {
        store.close();
      }
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "falls back to GitHub default branch and then main when origin/HEAD is unset",
    async () => {
      // 1. Unset origin/HEAD -> GitHub default branch returns "develop"
      const fixtureDevelop = createGitRepoFixture({ defaultBranch: "develop" });
      runGitSync(fixtureDevelop.cloneDir, [
        "remote",
        "set-head",
        "origin",
        "--delete",
      ]);

      const captureDevelop = path.join(fixtureDevelop.rootDir, "develop.txt");

      writeHopperConfig(
        fixtureDevelop.cloneDir,
        makeWorktreeConfig(),
        makeCommandOnlyPipeline(
          `printf '%s' "$HOPPER_BASE_BRANCH" > "${captureDevelop}"`
        )
      );

      const storeDevelop = createRunStore({
        dbPath: path.join(fixtureDevelop.rootDir, "runs.db"),
      });

      try {
        const fakeDevelop = createFakeRunHost({
          cwd: fixtureDevelop.cloneDir,
          env: { ...process.env, XDG_STATE_HOME: fixtureDevelop.xdgStateHome },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            fetchDefaultBranch: async () => await Promise.resolve("develop"),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(2),
              }),
          },
          shell: { runCommandProcess: defaultShellCommandProcessRunner },
          store: { kind: "borrowed", store: storeDevelop },
        });

        const result = await executeIssue(
          ["2"],
          { yes: true },
          fakeDevelop.host
        );

        expect(result.exitCode).toBe(0);
        expect(readFileSync(captureDevelop, "utf-8")).toBe("develop");
      } finally {
        storeDevelop.close();
      }

      // 2. Unset origin/HEAD + GitHub returns null -> falls back to "main"
      const fixtureMain = createGitRepoFixture({ defaultBranch: "main" });
      runGitSync(fixtureMain.cloneDir, [
        "remote",
        "set-head",
        "origin",
        "--delete",
      ]);

      const captureMain = path.join(fixtureMain.rootDir, "main.txt");

      writeHopperConfig(
        fixtureMain.cloneDir,
        makeWorktreeConfig(),
        makeCommandOnlyPipeline(
          `printf '%s' "$HOPPER_BASE_BRANCH" > "${captureMain}"`
        )
      );

      const storeMain = createRunStore({
        dbPath: path.join(fixtureMain.rootDir, "runs.db"),
      });

      try {
        const fakeMain = createFakeRunHost({
          cwd: fixtureMain.cloneDir,
          env: { ...process.env, XDG_STATE_HOME: fixtureMain.xdgStateHome },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            fetchDefaultBranch: async () => await Promise.resolve(null),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(3),
              }),
          },
          shell: { runCommandProcess: defaultShellCommandProcessRunner },
          store: { kind: "borrowed", store: storeMain },
        });

        const result = await executeIssue(["3"], { yes: true }, fakeMain.host);
        expect(result.exitCode).toBe(0);
        expect(readFileSync(captureMain, "utf-8")).toBe("main");
      } finally {
        storeMain.close();
      }
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "supports explicit baseBranch.mode branch and fails fast when git fetch fails",
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "main" });

      // Push a second branch `release/v2` to bare origin
      runGitSync(fixture.cloneDir, ["checkout", "-b", "release/v2"]);
      writeFileSync(path.join(fixture.cloneDir, "VERSION"), "2.0.0\n");
      runGitSync(fixture.cloneDir, ["add", "VERSION"]);
      runGitSync(fixture.cloneDir, ["commit", "-m", "release v2"]);
      runGitSync(fixture.cloneDir, ["push", "origin", "release/v2"]);
      runGitSync(fixture.cloneDir, ["checkout", "main"]);

      const captureFile = path.join(fixture.rootDir, "explicit.txt");

      writeHopperConfig(
        fixture.cloneDir,
        makeWorktreeConfig({
          baseBranch: { mode: "branch", name: "release/v2" },
        }),
        makeCommandOnlyPipeline(
          `printf '%s|%s' "$HOPPER_BASE_BRANCH" "$(cat VERSION)" > "${captureFile}"`
        )
      );

      const store = createRunStore({
        dbPath: path.join(fixture.rootDir, "runs.db"),
      });

      try {
        const fake = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { ...process.env, XDG_STATE_HOME: fixture.xdgStateHome },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(4),
              }),
          },
          shell: { runCommandProcess: defaultShellCommandProcessRunner },
          store: { kind: "borrowed", store },
        });

        const okResult = await executeIssue(["4"], { yes: true }, fake.host);
        expect(okResult.exitCode).toBe(0);
        expect(readFileSync(captureFile, "utf-8")).toBe("release/v2|2.0.0");

        // Now configure a nonexistent branch so `git fetch origin nonexistent` fails fast
        const stepRanMarker = path.join(fixture.rootDir, "step-ran.txt");

        writeHopperConfig(
          fixture.cloneDir,
          makeWorktreeConfig({
            baseBranch: { mode: "branch", name: "does-not-exist" },
          }),
          makeCommandOnlyPipeline(`touch "${stepRanMarker}"`)
        );

        const failResult = await executeIssue(["4"], { yes: true }, fake.host);
        expect(failResult.exitCode).toBe(1);
        expect(existsSync(stepRanMarker)).toBe(false);
      } finally {
        store.close();
      }
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "snapshots config and prompt files from a dirty main checkout without leaking dirty or untracked files into the worktree",
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "main" });

      // Dirty tracked file + untracked local file + uncommitted prompt file in main checkout
      writeFileSync(
        path.join(fixture.cloneDir, "README.md"),
        "LOCAL UNCOMMITTED EDIT\n"
      );
      writeFileSync(
        path.join(fixture.cloneDir, "UNTRACKED_LOCAL.txt"),
        "do-not-leak\n"
      );
      mkdirSync(path.join(fixture.cloneDir, ".hopper", "prompts"), {
        recursive: true,
      });
      writeFileSync(
        path.join(fixture.cloneDir, ".hopper", "prompts", "impl.md"),
        "Custom uncommitted prompt for #{{issue.number}}"
      );

      const captureFile = path.join(fixture.rootDir, "isolation.txt");
      let capturedPrompt = "";

      const fakeAgy = createFakeAgyTurnTransport({
        promptTurn: async (opts) => {
          capturedPrompt = opts.promptText;

          return await Promise.resolve({
            ok: true,
            conversationId: "conv-iso",
            response: "ok",
            stderr: "",
            activeExecutionMs: 10,
            humanWaitMs: 0,
          });
        },
      });

      writeHopperConfig(
        fixture.cloneDir,
        makeWorktreeConfig({ requireCleanExit: false }),
        {
          implement: {
            conversation: "shared",
            steps: [
              {
                name: "CheckIsolation",
                type: "command",
                command: `printf '%s|%s' "$(cat README.md)" "$(test -f UNTRACKED_LOCAL.txt && echo LEAKED || echo CLEAN)" > "${captureFile}" && echo "worktree edit" > README.md`,
                timeoutSeconds: 30,
                addToContext: { mode: "basic" },
                onSuccess: { action: "continue" },
                onFail: { action: "stop", outcome: "fail" },
              },
              {
                name: "PromptStep",
                type: "prompt",
                model: "gemini-4-hydrogen-low",
                permissions: "auto",
                timeoutSeconds: 30,
                prompt: { source: "file", path: ".hopper/prompts/impl.md" },
              },
            ],
          },
        }
      );

      const store = createRunStore({
        dbPath: path.join(fixture.rootDir, "runs.db"),
      });

      try {
        const fake = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { ...process.env, XDG_STATE_HOME: fixture.xdgStateHome },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(7),
              }),
          },
          agy: {
            readiness: makeReadyAgyReadiness(),
            transport: fakeAgy.transport,
          },
          shell: { runCommandProcess: defaultShellCommandProcessRunner },
          store: { kind: "borrowed", store },
        });

        const result = await executeIssue(["7"], { yes: true }, fake.host);
        expect(result.exitCode).toBe(0);

        // Worktree saw clean committed README.md and no untracked file
        expect(readFileSync(captureFile, "utf-8")).toBe("# main|CLEAN");
        // Prompt was snapshotted from the uncommitted file in main checkout
        expect(capturedPrompt).toContain("Custom uncommitted prompt for #7");
        // Main checkout's dirty edits and untracked files remained untouched
        expect(
          readFileSync(path.join(fixture.cloneDir, "README.md"), "utf-8")
        ).toBe("LOCAL UNCOMMITTED EDIT\n");
        expect(
          readFileSync(
            path.join(fixture.cloneDir, "UNTRACKED_LOCAL.txt"),
            "utf-8"
          )
        ).toBe("do-not-leak\n");
      } finally {
        store.close();
      }
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "rebases sequential hopper flow Runs onto the latest origin/<base> commit and records main projectRoot in Run Store",
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "main" });
      const logFile = path.join(fixture.rootDir, "flow-log.txt");

      // Step 1 on issue #10 pushes a new commit to origin/main; issue #11 verifies it starts from that commit.
      writeHopperConfig(
        fixture.cloneDir,
        makeWorktreeConfig(),
        makeCommandOnlyPipeline(
          [
            `if [ ! -f issue-10.txt ]; then`,
            `  echo "from-issue-10" > issue-10.txt`,
            `  git add issue-10.txt`,
            `  git -c user.name="Hopper" -c user.email="hopper@example.com" commit -m "ship issue 10"`,
            `  git push origin HEAD:refs/heads/main`,
            `  echo "run1:pushed" >> "${logFile}"`,
            `else`,
            `  echo "run2:saw-$(cat issue-10.txt)" >> "${logFile}"`,
            `fi`,
          ].join("\n")
        )
      );

      const store = createRunStore({
        dbPath: path.join(fixture.rootDir, "runs.db"),
      });

      try {
        const openIssues = [makeOpenIssue(10), makeOpenIssue(11)];

        const fake = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { ...process.env, XDG_STATE_HOME: fixture.xdgStateHome },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchOpenIssues: async () =>
              await Promise.resolve({ ok: true, issues: openIssues }),
            fetchIssueContext: async ({ issueNumber }) =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(issueNumber),
              }),
          },
          shell: { runCommandProcess: defaultShellCommandProcessRunner },
          store: { kind: "borrowed", store },
        });

        const result = await executeFlow([], { yes: true }, fake.host);
        expect(result.exitCode).toBe(0);

        expect(readFileSync(logFile, "utf-8").trim().split("\n")).toEqual([
          "run1:pushed",
          "run2:saw-from-issue-10",
        ]);

        const runs = store.listRuns();
        expect(runs).toHaveLength(2);

        for (const run of runs) {
          expect(run.projectRoot).toBe(fixture.cloneDir);
          expect(run.status).toBe("succeeded");
        }

        expect(listRepoWorktrees(fixture.xdgStateHome)).toEqual([]);
      } finally {
        store.close();
      }
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "copies present copyFiles before setup, skips missing entries with a notice, and rejects symlink escapes",
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "main" });

      writeFileSync(
        path.join(fixture.cloneDir, ".gitignore"),
        ".env\nconfig/local.json\n"
      );
      runGitSync(fixture.cloneDir, ["add", ".gitignore"]);
      runGitSync(fixture.cloneDir, ["commit", "-m", "ignore local files"]);
      runGitSync(fixture.cloneDir, ["push", "origin", "main"]);

      writeFileSync(path.join(fixture.cloneDir, ".env"), "SECRET_KEY=ok\n");
      mkdirSync(path.join(fixture.cloneDir, "config"), { recursive: true });
      writeFileSync(
        path.join(fixture.cloneDir, "config", "local.json"),
        '{"ok":true}\n'
      );

      const setupCapture = path.join(fixture.rootDir, "setup-saw.txt");

      writeHopperConfig(
        fixture.cloneDir,
        makeWorktreeConfig({
          copyFiles: [".env", "config/local.json", ".env.missing"],
          setup: {
            mode: "command",
            command: `printf '%s|%s|%s' "$(cat .env)" "$(cat config/local.json)" "$HOPPER_WORKSPACE_MODE:$HOPPER_BASE_BRANCH" > "${setupCapture}"`,
            timeoutSeconds: 30,
          },
        }),
        makeCommandOnlyPipeline("test -f .env && test -f config/local.json")
      );

      const store = createRunStore({
        dbPath: path.join(fixture.rootDir, "runs.db"),
      });

      try {
        const fake = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { ...process.env, XDG_STATE_HOME: fixture.xdgStateHome },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(20),
              }),
          },
          shell: { runCommandProcess: defaultShellCommandProcessRunner },
          store: { kind: "borrowed", store },
        });

        const okResult = await executeIssue(["20"], { yes: true }, fake.host);
        expect(okResult.exitCode).toBe(0);
        expect(readFileSync(setupCapture, "utf-8")).toBe(
          'SECRET_KEY=ok|{"ok":true}|worktree:main'
        );
        expect(
          fake.stderrLines.some((line) => line.includes(".env.missing"))
        ).toBe(true);

        // Now test symlink pointing outside projectRoot -> rejected before copying or running Step 1
        const outsideSecret = path.join(fixture.rootDir, "outside-secret.txt");
        writeFileSync(outsideSecret, "TOP_SECRET\n");
        symlinkSync(outsideSecret, path.join(fixture.cloneDir, "escape-link"));

        const stepRan = path.join(fixture.rootDir, "symlink-step-ran.txt");

        writeHopperConfig(
          fixture.cloneDir,
          makeWorktreeConfig({ copyFiles: [".env", "escape-link"] }),
          makeCommandOnlyPipeline(`touch "${stepRan}"`)
        );

        const escapeResult = await executeIssue(
          ["20"],
          { yes: true, keepWorktree: true },
          fake.host
        );

        expect(escapeResult.exitCode).toBe(1);
        expect(existsSync(stepRan)).toBe(false);

        // Even with --keep-worktree, .env must not have been partially copied before rejecting escape-link
        const preservedDirs = listRepoWorktrees(fixture.xdgStateHome);
        expect(preservedDirs).toHaveLength(1);

        const preservedPath = path.join(
          resolveWorktreesRootDir({
            env: { XDG_STATE_HOME: fixture.xdgStateHome },
          }),
          `${TEST_REPO.owner}-${TEST_REPO.repo}`,
          preservedDirs[0] ?? ""
        );

        expect(existsSync(path.join(preservedPath, ".env"))).toBe(false);
        expect(existsSync(path.join(preservedPath, "escape-link"))).toBe(false);
      } finally {
        store.close();
      }
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "aborts before Step 1 on setup command non-zero exit, timeout, and AbortSignal cancellation",
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "main" });
      const stepRan = path.join(fixture.rootDir, "setup-fail-step.txt");

      const store = createRunStore({
        dbPath: path.join(fixture.rootDir, "runs.db"),
      });

      try {
        // 1. Non-zero exit
        writeHopperConfig(
          fixture.cloneDir,
          makeWorktreeConfig({
            setup: {
              mode: "command",
              command: "echo 'setup broke' >&2 && exit 7",
              timeoutSeconds: 30,
            },
          }),
          makeCommandOnlyPipeline(`touch "${stepRan}"`)
        );

        const fakeFail = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { ...process.env, XDG_STATE_HOME: fixture.xdgStateHome },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(30),
              }),
          },
          shell: { runCommandProcess: defaultShellCommandProcessRunner },
          store: { kind: "borrowed", store },
        });

        const failRes = await executeIssue(
          ["30"],
          { yes: true },
          fakeFail.host
        );

        expect(failRes.exitCode).toBe(1);
        expect(existsSync(stepRan)).toBe(false);
        expect(listRepoWorktrees(fixture.xdgStateHome)).toEqual([]);

        // 2. Timeout
        writeHopperConfig(
          fixture.cloneDir,
          makeWorktreeConfig({
            setup: {
              mode: "command",
              command: "sleep 5",
              timeoutSeconds: 1,
            },
          }),
          makeCommandOnlyPipeline(`touch "${stepRan}"`)
        );

        const timeoutRes = await executeIssue(
          ["30"],
          { yes: true },
          fakeFail.host
        );

        expect(timeoutRes.exitCode).toBe(1);
        expect(existsSync(stepRan)).toBe(false);
        expect(listRepoWorktrees(fixture.xdgStateHome)).toEqual([]);

        // 3. Cancellation via AbortSignal during setup
        writeHopperConfig(
          fixture.cloneDir,
          makeWorktreeConfig({
            setup: {
              mode: "command",
              command: "sleep 10",
              timeoutSeconds: 30,
            },
          }),
          makeCommandOnlyPipeline(`touch "${stepRan}"`)
        );

        const abortController = new AbortController();

        const fakeCancel = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { ...process.env, XDG_STATE_HOME: fixture.xdgStateHome },
          signals: { externalSignal: abortController.signal },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(31),
              }),
          },
          shell: {
            runCommandProcess: createAbortOnStartCommandRunner(abortController),
          },
          store: { kind: "borrowed", store },
        });

        const cancelRes = await executeIssue(
          ["31"],
          { yes: true },
          fakeCancel.host
        );

        expect(cancelRes.exitCode).toBe(130);
        expect(existsSync(stepRan)).toBe(false);
        expect(listRepoWorktrees(fixture.xdgStateHome)).toEqual([]);
      } finally {
        store.close();
      }
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "overrides workspace.mode worktree with --in-place, skips worktree creation, and omits --add-dir from agy",
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "main" });

      const harness = createFakeAgyHarness({
        acpTurns: [
          {
            sessionId: "sess-inplace-1",
            finalChunks: ["Done in place."],
          },
        ],
        printTurns: [
          {
            conversationId: "sess-inplace-1",
            response: "Summary in place.",
          },
        ],
      });

      activeHarnesses.push(harness);

      const captureFile = path.join(fixture.rootDir, "inplace.txt");

      writeHopperConfig(
        fixture.cloneDir,
        makeWorktreeConfig({
          setup: { mode: "command", command: "exit 99", timeoutSeconds: 10 },
        }),
        {
          implement: {
            conversation: "isolated",
            steps: [
              {
                name: "Inspect",
                type: "command",
                command: `printf '%s|%s|%s' "$(pwd)" "$HOPPER_WORKSPACE_MODE" "\${HOPPER_BASE_BRANCH:-UNSET}" > "${captureFile}"`,
                timeoutSeconds: 30,
                addToContext: { mode: "basic" },
                onSuccess: { action: "continue" },
                onFail: { action: "stop", outcome: "fail" },
              },
              {
                name: "Implement",
                type: "prompt",
                model: "gemini-4-hydrogen-low",
                permissions: "auto",
                timeoutSeconds: 30,
                prompt: { source: "inline", text: "Fix #{{issue.number}}" },
                addToContext: {
                  mode: "summarize",
                  model: "gemini-4-hydrogen-low",
                  timeoutSeconds: 30,
                },
              },
            ],
          },
        }
      );

      const store = createRunStore({
        dbPath: path.join(fixture.rootDir, "runs.db"),
      });

      try {
        const fake = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: {
            ...harness.env(),
            HOPPER_BASE_BRANCH: "outer-worktree-base",
            XDG_STATE_HOME: fixture.xdgStateHome,
          },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(50),
              }),
          },
          agy: {
            readiness: makeReadyAgyReadiness(),
            transport: createAgyTurnTransport(),
          },
          shell: { runCommandProcess: defaultShellCommandProcessRunner },
          store: { kind: "borrowed", store },
        });

        const result = await executeIssue(
          ["50"],
          { yes: true, inPlace: true },
          fake.host
        );

        expect(result.exitCode).toBe(0);

        const [cmdCwd, modeEnv, baseEnv] = readFileSync(
          captureFile,
          "utf-8"
        ).split("|");

        expect(cmdCwd).toBe(fixture.cloneDir);
        expect(modeEnv).toBe("in-place");
        expect(baseEnv).toBe("UNSET");

        // No worktrees directory was created
        expect(
          existsSync(
            resolveWorktreesRootDir({
              env: { XDG_STATE_HOME: fixture.xdgStateHome },
            })
          )
        ).toBe(false);

        // agy acp and agy summarize omitted --add-dir
        const invocations = harness
          .readTranscript()
          .filter(
            (entry) =>
              entry.kind === "invocation" &&
              (entry.mode === "acp" || entry.mode === "print")
          );

        expect(invocations).toHaveLength(2);

        for (const invocation of invocations) {
          expect(invocation.cwd).toBe(fixture.cloneDir);
          expect(invocation.args).not.toContain("--add-dir");
        }

        // Run Store recorded main repo root
        const runs = store.listRuns();
        expect(runs).toHaveLength(1);
        expect(runs[0]?.projectRoot).toBe(fixture.cloneDir);
      } finally {
        store.close();
      }
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );
});

const localBranchExists = (repoDir: string, branchName: string): boolean => {
  const result = spawnSync(
    "git",
    ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
    { cwd: repoDir }
  );

  return result.status === 0;
};

const CLEAN_SCENARIO_COMMANDS: Record<
  "succeeded" | "failed" | "interrupted",
  string
> = {
  succeeded: "true",
  failed: "exit 2",
  interrupted: "sleep 10",
};

const runCleanCleanupScenario = async (options: {
  cleanup: WorkspaceWorktree["cleanup"];
  keepWorktree?: boolean;
  outcome: "succeeded" | "failed" | "interrupted";
}) => {
  const fixture = createGitRepoFixture({ defaultBranch: "main" });

  const store = createRunStore({
    dbPath: path.join(fixture.rootDir, "runs.db"),
  });

  writeHopperConfig(
    fixture.cloneDir,
    makeWorktreeConfig({
      cleanup: options.cleanup,
      requireCleanExit: true,
    }),
    makeCommandOnlyPipeline(CLEAN_SCENARIO_COMMANDS[options.outcome])
  );

  const abortController = new AbortController();

  try {
    const fake = createFakeRunHost({
      cwd: fixture.cloneDir,
      env: { ...process.env, XDG_STATE_HOME: fixture.xdgStateHome },
      signals:
        options.outcome === "interrupted"
          ? { externalSignal: abortController.signal }
          : undefined,
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
        resolveAuth: async () => await Promise.resolve(TEST_AUTH),
        fetchIssueContext: async () =>
          await Promise.resolve({
            ok: true,
            context: makeIssueContext(300),
          }),
      },
      shell: {
        runCommandProcess:
          options.outcome === "interrupted"
            ? createAbortOnStartCommandRunner(abortController)
            : defaultShellCommandProcessRunner,
      },
      store: { kind: "borrowed", store },
    });

    const result = await executeIssue(
      ["300"],
      { yes: true, keepWorktree: options.keepWorktree },
      fake.host
    );

    return {
      exitCode: result.exitCode,
      remainingWorktrees: listRepoWorktrees(fixture.xdgStateHome),
      stderr: fake.stderrLines.join("\n"),
    };
  } finally {
    store.close();
  }
};

describe("post-Run worktree hygiene gate, cleanup policies, and local branch cleanup", () => {
  it(
    "accepts ancestor merge, squash merge with deleted remote branch, and open PR with upstream, removing clean worktrees and deleting local ticket branches",
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "main" });

      const store = createRunStore({
        dbPath: path.join(fixture.rootDir, "runs.db"),
      });

      const runTicketCommand = async (issueNumber: number, command: string) => {
        writeHopperConfig(
          fixture.cloneDir,
          makeWorktreeConfig({ cleanup: "on-success", requireCleanExit: true }),
          makeCommandOnlyPipeline(command)
        );

        const fake = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { ...process.env, XDG_STATE_HOME: fixture.xdgStateHome },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(issueNumber),
              }),
          },
          shell: { runCommandProcess: defaultShellCommandProcessRunner },
          store: { kind: "borrowed", store },
        });

        return await executeIssue(
          [String(issueNumber)],
          { yes: true },
          fake.host
        );
      };

      try {
        // 1. Ancestor merge (ticket branch pushed directly to origin/main)
        const mergeRes = await runTicketCommand(
          101,
          [
            `git checkout -b feat/ticket-101`,
            `echo "merged" > merged-101.txt`,
            `git add merged-101.txt`,
            `git -c user.name="Hopper" -c user.email="hopper@example.com" commit -m "feat: ticket 101"`,
            `git push origin HEAD:refs/heads/main`,
          ].join("\n")
        );

        expect(mergeRes.exitCode).toBe(0);
        expect(listRepoWorktrees(fixture.xdgStateHome)).toEqual([]);
        expect(localBranchExists(fixture.cloneDir, "feat/ticket-101")).toBe(
          false
        );

        // 2. Squash merge with deleted remote branch (HEAD is not ancestor of origin/main,
        //    but tree matches origin/main via `git diff --quiet HEAD origin/main`)
        const squashDir = path.join(fixture.rootDir, "squash-helper");

        const squashRes = await runTicketCommand(
          102,
          [
            `git checkout -b feat/ticket-102`,
            `echo "part1" > squash-102.txt`,
            `git add squash-102.txt`,
            `git -c user.name="Hopper" -c user.email="hopper@example.com" commit -m "wip 1"`,
            `echo "part2" >> squash-102.txt`,
            `git add squash-102.txt`,
            `git -c user.name="Hopper" -c user.email="hopper@example.com" commit -m "wip 2"`,
            `git push -u origin feat/ticket-102`,
            // Simulate GitHub squash merge on origin/main + remote branch deletion
            `git clone "${fixture.bareOriginDir}" "${squashDir}"`,
            `git -C "${squashDir}" checkout main`,
            `git -C "${squashDir}" -c user.name="Hopper" -c user.email="hopper@example.com" merge --squash origin/feat/ticket-102`,
            `git -C "${squashDir}" -c user.name="Hopper" -c user.email="hopper@example.com" commit -m "squash: ticket 102"`,
            `git -C "${squashDir}" push origin main`,
            `git push origin --delete feat/ticket-102`,
          ].join("\n")
        );

        expect(squashRes.exitCode).toBe(0);
        expect(listRepoWorktrees(fixture.xdgStateHome)).toEqual([]);
        expect(localBranchExists(fixture.cloneDir, "feat/ticket-102")).toBe(
          false
        );

        // 3. Open PR: ticket branch pushed with upstream tracking ref and 0 commits ahead
        const openPrRes = await runTicketCommand(
          103,
          [
            `git checkout -b feat/ticket-103`,
            `echo "open-pr" > pr-103.txt`,
            `git add pr-103.txt`,
            `git -c user.name="Hopper" -c user.email="hopper@example.com" commit -m "feat: open pr 103"`,
            `git push -u origin feat/ticket-103`,
          ].join("\n")
        );

        expect(openPrRes.exitCode).toBe(0);
        expect(listRepoWorktrees(fixture.xdgStateHome)).toEqual([]);
        expect(localBranchExists(fixture.cloneDir, "feat/ticket-103")).toBe(
          false
        );

        // 4. Squash merge with deleted remote branch after origin/main advanced with
        //    concurrent commits (including edits to both unrelated files and another
        //    section of the same file)
        const advancedSquashDir = path.join(
          fixture.rootDir,
          "advanced-squash-helper"
        );

        // Seed a multi-line file on origin/main before the ticket branches off
        runGitSync(fixture.cloneDir, ["pull", "--ff-only", "origin", "main"]);
        writeFileSync(
          path.join(fixture.cloneDir, "shared-106.txt"),
          "line-1\nline-2\nline-3\nline-4\nline-5\n"
        );
        runGitSync(fixture.cloneDir, ["add", "shared-106.txt"]);
        runGitSync(fixture.cloneDir, ["commit", "-m", "seed shared-106.txt"]);
        runGitSync(fixture.cloneDir, ["push", "origin", "main"]);

        const advancedSquashRes = await runTicketCommand(
          106,
          [
            `git checkout -b feat/ticket-106`,
            `printf 'line-1\\nline-2\\nline-3\\nline-4\\nline-5\\nticket-106-line\\n' > shared-106.txt`,
            `echo "part1" > squash-106.txt`,
            `git add shared-106.txt squash-106.txt`,
            `git -c user.name="Hopper" -c user.email="hopper@example.com" commit -m "wip 1"`,
            `echo "part2" >> squash-106.txt`,
            `git add squash-106.txt`,
            `git -c user.name="Hopper" -c user.email="hopper@example.com" commit -m "wip 2"`,
            `git push -u origin feat/ticket-106`,
            // Advance origin/main with an unrelated file and an edit to the top of shared-106.txt
            `git clone "${fixture.bareOriginDir}" "${advancedSquashDir}"`,
            `git -C "${advancedSquashDir}" checkout main`,
            `echo "concurrent-main" > "${advancedSquashDir}/concurrent-main.txt"`,
            `printf 'main-top-line\\nline-1\\nline-2\\nline-3\\nline-4\\nline-5\\n' > "${advancedSquashDir}/shared-106.txt"`,
            `git -C "${advancedSquashDir}" add concurrent-main.txt shared-106.txt`,
            `git -C "${advancedSquashDir}" -c user.name="Hopper" -c user.email="hopper@example.com" commit -m "concurrent commit on main"`,
            // Squash-merge feat/ticket-106 onto the moved main and delete the remote branch
            `git -C "${advancedSquashDir}" -c user.name="Hopper" -c user.email="hopper@example.com" merge --squash origin/feat/ticket-106`,
            `git -C "${advancedSquashDir}" -c user.name="Hopper" -c user.email="hopper@example.com" commit -m "squash: ticket 106"`,
            `git -C "${advancedSquashDir}" push origin main`,
            `git push origin --delete feat/ticket-106`,
          ].join("\n")
        );

        expect(advancedSquashRes.exitCode).toBe(0);
        expect(listRepoWorktrees(fixture.xdgStateHome)).toEqual([]);
        expect(localBranchExists(fixture.cloneDir, "feat/ticket-106")).toBe(
          false
        );

        // Main branch must never be deleted
        expect(localBranchExists(fixture.cloneDir, "main")).toBe(true);
      } finally {
        store.close();
      }
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "never deletes the base branch or a ticket branch checked out in another worktree during teardown",
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "main" });

      // Switch main checkout away from `main` so worktree can check out `main` cleanly
      runGitSync(fixture.cloneDir, ["checkout", "--detach", "HEAD"]);

      writeHopperConfig(
        fixture.cloneDir,
        makeWorktreeConfig({ cleanup: "on-success", requireCleanExit: true }),
        makeCommandOnlyPipeline("git checkout main")
      );

      const store = createRunStore({
        dbPath: path.join(fixture.rootDir, "runs.db"),
      });

      try {
        const fake = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { ...process.env, XDG_STATE_HOME: fixture.xdgStateHome },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async ({ issueNumber }) =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(issueNumber),
              }),
          },
          shell: { runCommandProcess: defaultShellCommandProcessRunner },
          store: { kind: "borrowed", store },
        });

        const baseRes = await executeIssue(["104"], { yes: true }, fake.host);
        expect(baseRes.exitCode).toBe(0);
        expect(listRepoWorktrees(fixture.xdgStateHome)).toEqual([]);
        expect(localBranchExists(fixture.cloneDir, "main")).toBe(true);

        // Now check out `feat/shared-105` in the main checkout and also in the worktree
        // via `--ignore-other-worktrees`; teardown must NOT delete it since it is checked out elsewhere.
        runGitSync(fixture.cloneDir, ["checkout", "-b", "feat/shared-105"]);
        runGitSync(fixture.cloneDir, [
          "push",
          "-u",
          "origin",
          "feat/shared-105",
        ]);

        writeHopperConfig(
          fixture.cloneDir,
          makeWorktreeConfig({ cleanup: "on-success", requireCleanExit: true }),
          makeCommandOnlyPipeline(
            "git checkout --ignore-other-worktrees feat/shared-105"
          )
        );

        const sharedRes = await executeIssue(["105"], { yes: true }, fake.host);
        expect(sharedRes.exitCode).toBe(0);
        expect(listRepoWorktrees(fixture.xdgStateHome)).toEqual([]);
        expect(localBranchExists(fixture.cloneDir, "feat/shared-105")).toBe(
          true
        );
      } finally {
        store.close();
      }
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "never deletes dirty or unpushed worktrees even under cleanup always, enforces requireCleanExit, and prints path, reason, and removal command",
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "main" });

      const store = createRunStore({
        dbPath: path.join(fixture.rootDir, "runs.db"),
      });

      const executeCase = async (options: {
        issueNumber: number;
        command: string;
        requireCleanExit: boolean;
      }) => {
        writeHopperConfig(
          fixture.cloneDir,
          makeWorktreeConfig({
            cleanup: "always",
            requireCleanExit: options.requireCleanExit,
          }),
          makeCommandOnlyPipeline(options.command)
        );

        const fake = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { ...process.env, XDG_STATE_HOME: fixture.xdgStateHome },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(options.issueNumber),
              }),
          },
          shell: { runCommandProcess: defaultShellCommandProcessRunner },
          store: { kind: "borrowed", store },
        });

        const result = await executeIssue(
          [String(options.issueNumber)],
          { yes: true },
          fake.host
        );

        return { result, stderr: fake.stderrLines.join("\n") };
      };

      try {
        // 1. Dirty working tree + requireCleanExit: true + cleanup: "always"
        const dirtyStrict = await executeCase({
          issueNumber: 201,
          command: `echo "uncommitted" > dirty.txt`,
          requireCleanExit: true,
        });

        expect(dirtyStrict.result.exitCode).toBe(1);
        expect(dirtyStrict.stderr).toContain("Preserved worktree at ");
        expect(dirtyStrict.stderr).toContain("uncommitted changes");
        expect(dirtyStrict.stderr).toContain("git worktree remove ");

        // 2. Unpushed commit (no upstream) + requireCleanExit: true + cleanup: "always"
        const noUpstream = await executeCase({
          issueNumber: 202,
          command: [
            `git checkout -b feat/unpushed-202`,
            `echo "local" > local-202.txt`,
            `git add local-202.txt`,
            `git -c user.name="Hopper" -c user.email="hopper@example.com" commit -m "unpushed"`,
          ].join("\n"),
          requireCleanExit: true,
        });

        expect(noUpstream.result.exitCode).toBe(1);
        expect(noUpstream.stderr).toContain("Preserved worktree at ");
        expect(noUpstream.stderr).toContain("unpushed commits");
        expect(noUpstream.stderr).toContain("git worktree remove ");

        // 3. Branch ahead of upstream (@{u}..HEAD > 0) + requireCleanExit: true + cleanup: "always"
        const aheadOfUpstream = await executeCase({
          issueNumber: 203,
          command: [
            `git checkout -b feat/ahead-203`,
            `echo "v1" > ahead-203.txt`,
            `git add ahead-203.txt`,
            `git -c user.name="Hopper" -c user.email="hopper@example.com" commit -m "v1"`,
            `git push -u origin feat/ahead-203`,
            `echo "v2" >> ahead-203.txt`,
            `git add ahead-203.txt`,
            `git -c user.name="Hopper" -c user.email="hopper@example.com" commit -m "v2 unpushed"`,
          ].join("\n"),
          requireCleanExit: true,
        });

        expect(aheadOfUpstream.result.exitCode).toBe(1);
        expect(aheadOfUpstream.stderr).toContain("Preserved worktree at ");
        expect(aheadOfUpstream.stderr).toContain("unpushed commits");
        expect(aheadOfUpstream.stderr).toContain("git worktree remove ");

        // 4. Extra unpushed commit after squash merge onto an advanced origin/main
        const partialSquashDir = path.join(
          fixture.rootDir,
          "partial-squash-helper"
        );

        const partialSquash = await executeCase({
          issueNumber: 205,
          command: [
            `git checkout -b feat/partial-205`,
            `echo "merged-part" > partial-205.txt`,
            `git add partial-205.txt`,
            `git -c user.name="Hopper" -c user.email="hopper@example.com" commit -m "merged part"`,
            `git push -u origin feat/partial-205`,
            `git clone "${fixture.bareOriginDir}" "${partialSquashDir}"`,
            `git -C "${partialSquashDir}" checkout main`,
            `echo "other" > "${partialSquashDir}/other-205.txt"`,
            `git -C "${partialSquashDir}" add other-205.txt`,
            `git -C "${partialSquashDir}" -c user.name="Hopper" -c user.email="hopper@example.com" commit -m "advance main"`,
            `git -C "${partialSquashDir}" merge --squash origin/feat/partial-205`,
            `git -C "${partialSquashDir}" -c user.name="Hopper" -c user.email="hopper@example.com" commit -m "squash 205"`,
            `git -C "${partialSquashDir}" push origin main`,
            `git push origin --delete feat/partial-205`,
            // Add an extra local commit that was never merged or pushed
            `echo "unpushed-part" > unpushed-205.txt`,
            `git add unpushed-205.txt`,
            `git -c user.name="Hopper" -c user.email="hopper@example.com" commit -m "unpushed follow-up"`,
          ].join("\n"),
          requireCleanExit: true,
        });

        expect(partialSquash.result.exitCode).toBe(1);
        expect(partialSquash.stderr).toContain("Preserved worktree at ");
        expect(partialSquash.stderr).toContain("unpushed commits");
        expect(partialSquash.stderr).toContain("git worktree remove ");

        // 5. Dirty working tree + requireCleanExit: false + cleanup: "always"
        //    -> Run stays succeeded, worktree STILL preserved
        const dirtyRelaxed = await executeCase({
          issueNumber: 204,
          command: `echo "keep-me" > relaxed.txt`,
          requireCleanExit: false,
        });

        expect(dirtyRelaxed.result.exitCode).toBe(0);
        expect(dirtyRelaxed.stderr).toContain("Preserved worktree at ");
        expect(dirtyRelaxed.stderr).toContain("uncommitted changes");
        expect(dirtyRelaxed.stderr).toContain("git worktree remove ");

        // All 5 dirty/unpushed worktrees must still exist on disk
        expect(listRepoWorktrees(fixture.xdgStateHome)).toHaveLength(5);

        const runsByIssue = new Map(
          store.listRuns().map((run) => [run.issue.number, run])
        );

        expect(runsByIssue.get(201)?.status).toBe("failed");
        expect(runsByIssue.get(202)?.status).toBe("failed");
        expect(runsByIssue.get(203)?.status).toBe("failed");
        expect(runsByIssue.get(205)?.status).toBe("failed");
        expect(runsByIssue.get(204)?.status).toBe("succeeded");
      } finally {
        store.close();
      }
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "preserves clean worktrees under cleanup never, --keep-worktree, and cleanup on-success on failure or interruption",
    async () => {
      // cleanup: "never" preserves on success, failure, and interruption
      const neverSuccess = await runCleanCleanupScenario({
        cleanup: "never",
        outcome: "succeeded",
      });

      expect(neverSuccess.exitCode).toBe(0);
      expect(neverSuccess.remainingWorktrees).toHaveLength(1);
      expect(neverSuccess.stderr).toContain('cleanup policy is "never"');
      expect(neverSuccess.stderr).toContain("git worktree remove ");

      const neverFail = await runCleanCleanupScenario({
        cleanup: "never",
        outcome: "failed",
      });

      expect(neverFail.exitCode).toBe(1);
      expect(neverFail.remainingWorktrees).toHaveLength(1);
      expect(neverFail.stderr).toContain('cleanup policy is "never"');
      expect(neverFail.stderr).toContain("git worktree remove ");

      // --keep-worktree preserves even under cleanup: "always"
      const keepAlways = await runCleanCleanupScenario({
        cleanup: "always",
        keepWorktree: true,
        outcome: "succeeded",
      });

      expect(keepAlways.exitCode).toBe(0);
      expect(keepAlways.remainingWorktrees).toHaveLength(1);
      expect(keepAlways.stderr).toContain("--keep-worktree");
      expect(keepAlways.stderr).toContain("git worktree remove ");

      // cleanup: "on-success" preserves on failure and interruption
      const onSuccessFail = await runCleanCleanupScenario({
        cleanup: "on-success",
        outcome: "failed",
      });

      expect(onSuccessFail.exitCode).toBe(1);
      expect(onSuccessFail.remainingWorktrees).toHaveLength(1);
      expect(onSuccessFail.stderr).toContain(
        'run failed under cleanup "on-success"'
      );
      expect(onSuccessFail.stderr).toContain("git worktree remove ");

      const onSuccessInterrupt = await runCleanCleanupScenario({
        cleanup: "on-success",
        outcome: "interrupted",
      });

      expect(onSuccessInterrupt.exitCode).toBe(130);
      expect(onSuccessInterrupt.remainingWorktrees).toHaveLength(1);
      expect(onSuccessInterrupt.stderr).toContain(
        'run interrupted under cleanup "on-success"'
      );
      expect(onSuccessInterrupt.stderr).toContain("git worktree remove ");
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "removes clean worktrees under cleanup always across success, failure, and interruption",
    async () => {
      const alwaysSuccess = await runCleanCleanupScenario({
        cleanup: "always",
        outcome: "succeeded",
      });

      expect(alwaysSuccess.exitCode).toBe(0);
      expect(alwaysSuccess.remainingWorktrees).toEqual([]);

      const alwaysFail = await runCleanCleanupScenario({
        cleanup: "always",
        outcome: "failed",
      });

      expect(alwaysFail.exitCode).toBe(1);
      expect(alwaysFail.remainingWorktrees).toEqual([]);

      const alwaysInterrupt = await runCleanCleanupScenario({
        cleanup: "always",
        outcome: "interrupted",
      });

      expect(alwaysInterrupt.exitCode).toBe(130);
      expect(alwaysInterrupt.remainingWorktrees).toEqual([]);
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "halts hopper flow fail-fast when requireCleanExit catches dirty exit, unless --continue-on-error is passed",
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "main" });
      const markerFile = path.join(fixture.rootDir, "flow-hygiene-log.txt");

      // Issue 401 leaves a dirty file while exiting 0; Issue 402 stays clean and exits 0.
      writeHopperConfig(
        fixture.cloneDir,
        makeWorktreeConfig({ cleanup: "on-success", requireCleanExit: true }),
        makeCommandOnlyPipeline(
          [
            `if [ ! -f "${markerFile}" ]; then`,
            `  echo "first" >> "${markerFile}"`,
            `  echo "dirty" > left-behind.txt`,
            `else`,
            `  echo "second" >> "${markerFile}"`,
            `fi`,
          ].join("\n")
        )
      );

      const storeFailFast = createRunStore({
        dbPath: path.join(fixture.rootDir, "runs-fail-fast.db"),
      });

      try {
        const fakeFailFast = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { ...process.env, XDG_STATE_HOME: fixture.xdgStateHome },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchOpenIssues: async () =>
              await Promise.resolve({
                ok: true,
                issues: [makeOpenIssue(401), makeOpenIssue(402)],
              }),
            fetchIssueContext: async ({ issueNumber }) =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(issueNumber),
              }),
          },
          shell: { runCommandProcess: defaultShellCommandProcessRunner },
          store: { kind: "borrowed", store: storeFailFast },
        });

        const failFastRes = await executeFlow(
          [],
          { yes: true },
          fakeFailFast.host
        );

        expect(failFastRes.exitCode).toBe(1);
        expect(readFileSync(markerFile, "utf-8").trim().split("\n")).toEqual([
          "first",
        ]);
        expect(storeFailFast.listRuns()).toHaveLength(1);
        expect(storeFailFast.listRuns()[0]?.status).toBe("failed");
        expect(listRepoWorktrees(fixture.xdgStateHome)).toHaveLength(1);
      } finally {
        storeFailFast.close();
      }

      // Now test --continue-on-error: first issue fails hygiene, second issue still runs and succeeds
      rmSync(markerFile, { force: true });
      const xdgContinue = path.join(fixture.rootDir, "xdg-continue");

      const storeContinue = createRunStore({
        dbPath: path.join(fixture.rootDir, "runs-continue.db"),
      });

      try {
        const fakeContinue = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { ...process.env, XDG_STATE_HOME: xdgContinue },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchOpenIssues: async () =>
              await Promise.resolve({
                ok: true,
                issues: [makeOpenIssue(401), makeOpenIssue(402)],
              }),
            fetchIssueContext: async ({ issueNumber }) =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(issueNumber),
              }),
          },
          shell: { runCommandProcess: defaultShellCommandProcessRunner },
          store: { kind: "borrowed", store: storeContinue },
        });

        const continueRes = await executeFlow(
          [],
          { yes: true, continueOnError: true },
          fakeContinue.host
        );

        expect(continueRes.exitCode).toBe(1);
        expect(readFileSync(markerFile, "utf-8").trim().split("\n")).toEqual([
          "first",
          "second",
        ]);

        const runsByIssue = new Map(
          storeContinue.listRuns().map((run) => [run.issue.number, run])
        );

        expect(runsByIssue.get(401)?.status).toBe("failed");
        expect(runsByIssue.get(402)?.status).toBe("succeeded");
        // Only issue 401's dirty worktree is preserved; issue 402's clean worktree was removed
        expect(listRepoWorktrees(xdgContinue)).toHaveLength(1);
      } finally {
        storeContinue.close();
      }
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );
});

describe("worktree --add-dir scoping across Permission Modes, Outcome Handlers, and summarization", () => {
  it(
    'passes --add-dir <gitCommonDir> only on permissions: "auto" prompt Steps and prompt Outcome Handlers, and omits it on plan, accept-edits, dangerously-skip, and isolated summarization turns',
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "main" });

      const harness = createFakeAgyHarness({
        acpTurns: [
          { sessionId: "sess-plan", finalChunks: ["Plan done."] },
          { sessionId: "sess-accept", finalChunks: ["Accept-edits done."] },
          { sessionId: "sess-auto", finalChunks: ["Auto done."] },
          { sessionId: "sess-skip", finalChunks: ["Skip done."] },
          {
            sessionId: "sess-handler-plan",
            finalChunks: ["Handler plan done."],
          },
          {
            sessionId: "sess-handler-auto",
            finalChunks: ["Handler auto done."],
          },
        ],
        printTurns: [
          {
            conversationId: "sess-auto",
            response: "Summarized auto turn.",
          },
        ],
      });

      activeHarnesses.push(harness);

      writeHopperConfig(fixture.cloneDir, makeWorktreeConfig(), {
        implement: {
          conversation: "isolated",
          steps: [
            {
              name: "PlanStep",
              type: "prompt",
              model: "gemini-4-hydrogen-low",
              permissions: "plan",
              timeoutSeconds: 30,
              prompt: { source: "inline", text: "Plan #{{issue.number}}" },
              addToContext: { mode: "none" },
            },
            {
              name: "AcceptEditsStep",
              type: "prompt",
              model: "gemini-4-hydrogen-low",
              permissions: "accept-edits",
              timeoutSeconds: 30,
              prompt: { source: "inline", text: "Edit #{{issue.number}}" },
              addToContext: { mode: "none" },
            },
            {
              name: "AutoStep",
              type: "prompt",
              model: "gemini-4-hydrogen-low",
              permissions: "auto",
              timeoutSeconds: 30,
              prompt: { source: "inline", text: "Auto #{{issue.number}}" },
              addToContext: {
                mode: "summarize",
                model: "gemini-4-hydrogen-low",
                timeoutSeconds: 30,
              },
            },
            {
              name: "DangerouslySkipStep",
              type: "prompt",
              model: "gemini-4-hydrogen-low",
              permissions: "dangerously-skip",
              timeoutSeconds: 30,
              prompt: { source: "inline", text: "Skip #{{issue.number}}" },
              addToContext: { mode: "none" },
            },
            {
              name: "CmdWithPlanHandler",
              type: "command",
              command: "true",
              timeoutSeconds: 30,
              addToContext: { mode: "none" },
              onSuccess: {
                action: "prompt",
                model: "gemini-4-hydrogen-low",
                permissions: "plan",
                timeoutSeconds: 30,
                prompt: { source: "inline", text: "Review cmd output" },
                maxOutputChars: 1000,
                // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
                then: { action: "continue" },
              },
              onFail: { action: "stop", outcome: "fail" },
            },
            {
              name: "CmdWithAutoHandler",
              type: "command",
              command: "false",
              timeoutSeconds: 30,
              addToContext: { mode: "none" },
              onSuccess: { action: "continue" },
              onFail: {
                action: "prompt",
                model: "gemini-4-hydrogen-low",
                permissions: "auto",
                timeoutSeconds: 30,
                prompt: { source: "inline", text: "Repair cmd failure" },
                maxOutputChars: 1000,
                // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
                then: { action: "continue" },
              },
            },
          ],
        },
      });

      const store = createRunStore({
        dbPath: path.join(fixture.rootDir, "runs.db"),
      });

      try {
        const fake = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: {
            ...harness.env(),
            HOPPER_BASE_BRANCH: "outer-worktree-base",
            XDG_STATE_HOME: fixture.xdgStateHome,
          },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(51),
              }),
          },
          agy: {
            readiness: makeReadyAgyReadiness(),
            transport: createAgyTurnTransport(),
          },
          shell: { runCommandProcess: defaultShellCommandProcessRunner },
          store: { kind: "borrowed", store },
        });

        const result = await executeIssue(["51"], { yes: true }, fake.host);
        expect(result.exitCode).toBe(0);

        const invocations = harness
          .readTranscript()
          .filter(
            (entry) =>
              entry.kind === "invocation" &&
              (entry.mode === "acp" || entry.mode === "print")
          );

        // Order: plan, accept-edits, auto, summarize(print), dangerously-skip, handler(plan), handler(auto)
        expect(invocations).toHaveLength(7);

        const [
          planStep,
          acceptEditsStep,
          autoStep,
          summarizeTurn,
          dangerouslySkipStep,
          planHandler,
          autoHandler,
        ] = invocations;

        expect(planStep?.mode).toBe("acp");
        expect(planStep?.args).not.toContain("--add-dir");

        expect(acceptEditsStep?.mode).toBe("acp");
        expect(acceptEditsStep?.args).not.toContain("--add-dir");

        expect(autoStep?.mode).toBe("acp");
        expect(autoStep?.args).toContain("--add-dir");
        expect(autoStep?.args).toContain(fixture.gitCommonDir);

        expect(summarizeTurn?.mode).toBe("print");
        expect(summarizeTurn?.args).not.toContain("--add-dir");

        expect(dangerouslySkipStep?.mode).toBe("acp");
        expect(dangerouslySkipStep?.args).not.toContain("--add-dir");

        expect(planHandler?.mode).toBe("acp");
        expect(planHandler?.args).not.toContain("--add-dir");

        expect(autoHandler?.mode).toBe("acp");
        expect(autoHandler?.args).toContain("--add-dir");
        expect(autoHandler?.args).toContain(fixture.gitCommonDir);
      } finally {
        store.close();
      }
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );
});

const runShadowingScenario = async (params: {
  fixture: GitFixture;
  pipelines: HopperConfig["pipelines"];
  acpTurnCount: number;
  printTurnCount?: number;
  issueNumber?: number;
  keepWorktree?: boolean;
}) => {
  const harness = createFakeAgyHarness({
    acpTurns: Array.from({ length: params.acpTurnCount }, (_, index) => ({
      sessionId: `sess-shadow-${index + 1}`,
      finalChunks: ["Done."],
    })),
    printTurns: Array.from(
      { length: params.printTurnCount ?? 0 },
      (_, index) => ({
        conversationId: `sess-shadow-${index + 1}`,
        response: "Summary.",
      })
    ),
  });

  activeHarnesses.push(harness);

  writeHopperConfig(
    params.fixture.cloneDir,
    makeWorktreeConfig(),
    params.pipelines
  );

  const store = createRunStore({
    dbPath: path.join(
      params.fixture.rootDir,
      `runs-${params.issueNumber ?? 60}.db`
    ),
  });

  try {
    const fake = createFakeRunHost({
      cwd: params.fixture.cloneDir,
      env: {
        ...harness.env(),
        XDG_STATE_HOME: params.fixture.xdgStateHome,
      },
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
        resolveAuth: async () => await Promise.resolve(TEST_AUTH),
        fetchIssueContext: async () =>
          await Promise.resolve({
            ok: true,
            context: makeIssueContext(params.issueNumber ?? 60),
          }),
      },
      agy: {
        readiness: makeReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
      shell: { runCommandProcess: defaultShellCommandProcessRunner },
      store: { kind: "borrowed", store },
    });

    const result = await executeIssue(
      [String(params.issueNumber ?? 60)],
      { yes: true, keepWorktree: params.keepWorktree },
      fake.host
    );

    return {
      exitCode: result.exitCode,
      stderrText: fake.stderrLines.join("\n"),
      stderrLines: fake.stderrLines,
      runs: store.listRuns(),
    };
  } finally {
    store.close();
  }
};

const AUTO_STEP_PIPELINE: HopperConfig["pipelines"] = {
  implement: {
    conversation: "isolated",
    steps: [
      {
        name: "Implement",
        type: "prompt",
        model: "gemini-4-hydrogen-low",
        permissions: "auto",
        timeoutSeconds: 30,
        prompt: { source: "inline", text: "Fix #{{issue.number}}" },
        addToContext: { mode: "none" },
      },
    ],
  },
};

describe("worktree main-repo customization shadowing startup notice", () => {
  it(
    "emits a concise non-blocking startup notice when a tracked customization file (AGENTS.md) is dirty in main checkout",
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "main" });
      writeFileSync(path.join(fixture.cloneDir, "AGENTS.md"), "# Original\n");
      runGitSync(fixture.cloneDir, ["add", "AGENTS.md"]);
      runGitSync(fixture.cloneDir, ["commit", "-m", "add AGENTS.md"]);
      runGitSync(fixture.cloneDir, ["push", "origin", "main"]);

      // Make AGENTS.md dirty in <main-repo>
      writeFileSync(path.join(fixture.cloneDir, "AGENTS.md"), "# Modified\n");

      const outcome = await runShadowingScenario({
        fixture,
        pipelines: AUTO_STEP_PIPELINE,
        acpTurnCount: 1,
        issueNumber: 61,
      });

      expect(outcome.exitCode).toBe(0);
      expect(outcome.stderrText).toContain("agy 1.6.5");
      expect(outcome.stderrText).toContain("--add-dir");
      expect(outcome.stderrText).toContain("shadow");
      expect(outcome.stderrText).toContain("AGENTS.md");
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "emits a startup notice for an untracked skill under .agents/skills when the only auto turn is a prompt Outcome Handler",
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "main" });

      const skillDir = path.join(
        fixture.cloneDir,
        ".agents",
        "skills",
        "local"
      );

      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        path.join(skillDir, "SKILL.md"),
        "# Local untracked skill\n"
      );

      const pipelines: HopperConfig["pipelines"] = {
        implement: {
          conversation: "isolated",
          steps: [
            {
              name: "Check",
              type: "command",
              command: "true",
              timeoutSeconds: 30,
              addToContext: { mode: "none" },
              onSuccess: {
                action: "prompt",
                model: "gemini-4-hydrogen-low",
                permissions: "auto",
                timeoutSeconds: 30,
                prompt: { source: "inline", text: "Follow up" },
                maxOutputChars: 1000,
                // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
                then: { action: "continue" },
              },
              onFail: { action: "stop", outcome: "fail" },
            },
          ],
        },
      };

      const outcome = await runShadowingScenario({
        fixture,
        pipelines,
        acpTurnCount: 1,
        issueNumber: 62,
      });

      expect(outcome.exitCode).toBe(0);
      expect(outcome.stderrText).toContain("agy 1.6.5");
      expect(outcome.stderrText).toContain("--add-dir");
      expect(outcome.stderrText).toContain("shadow");
      expect(outcome.stderrText).toContain(".agents/skills");
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "emits a startup notice for a gitignored skill under .agent/skills",
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "main" });
      writeFileSync(
        path.join(fixture.cloneDir, ".gitignore"),
        ".agent/skills/\n"
      );
      runGitSync(fixture.cloneDir, ["add", ".gitignore"]);
      runGitSync(fixture.cloneDir, ["commit", "-m", "ignore .agent/skills"]);
      runGitSync(fixture.cloneDir, ["push", "origin", "main"]);

      const ignoredSkillDir = path.join(
        fixture.cloneDir,
        ".agent",
        "skills",
        "private"
      );

      mkdirSync(ignoredSkillDir, { recursive: true });
      writeFileSync(
        path.join(ignoredSkillDir, "SKILL.md"),
        "# Ignored local skill\n"
      );

      const outcome = await runShadowingScenario({
        fixture,
        pipelines: AUTO_STEP_PIPELINE,
        acpTurnCount: 1,
        issueNumber: 63,
      });

      expect(outcome.exitCode).toBe(0);
      expect(outcome.stderrText).toContain("agy 1.6.5");
      expect(outcome.stderrText).toContain("--add-dir");
      expect(outcome.stderrText).toContain("shadow");
      expect(outcome.stderrText).toContain(".agent/skills");
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "emits a startup notice for committed customization differences against origin/<base> even when main checkout is clean",
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "main" });
      const agentsDir = path.join(fixture.cloneDir, ".agents");
      mkdirSync(agentsDir, { recursive: true });
      writeFileSync(path.join(agentsDir, "skills.json"), '{"skills":[]}\n');
      runGitSync(fixture.cloneDir, ["add", ".agents/skills.json"]);
      runGitSync(fixture.cloneDir, [
        "commit",
        "-m",
        "local commit ahead of origin/main",
      ]);

      const outcome = await runShadowingScenario({
        fixture,
        pipelines: AUTO_STEP_PIPELINE,
        acpTurnCount: 1,
        issueNumber: 64,
      });

      expect(outcome.exitCode).toBe(0);
      expect(outcome.stderrText).toContain("agy 1.6.5");
      expect(outcome.stderrText).toContain("--add-dir");
      expect(outcome.stderrText).toContain("shadow");
      expect(outcome.stderrText).toContain(".agents/skills.json");
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "stays silent when customization paths are clean (even if unrelated files are dirty) or when the selected Pipeline has no auto prompt turns",
    async () => {
      // Case A: Unrelated dirty file, customization paths clean, auto turn present -> silent
      const cleanFixture = createGitRepoFixture({ defaultBranch: "main" });
      writeFileSync(
        path.join(cleanFixture.cloneDir, "README.md"),
        "# Dirty unrelated file\n"
      );

      const cleanOutcome = await runShadowingScenario({
        fixture: cleanFixture,
        pipelines: AUTO_STEP_PIPELINE,
        acpTurnCount: 1,
        issueNumber: 65,
      });

      expect(cleanOutcome.exitCode).toBe(0);
      expect(cleanOutcome.stderrText).not.toContain("shadow");
      expect(cleanOutcome.stderrText).not.toContain("agy 1.6.5");

      // Case B: Diverged customization paths, but Pipeline has only plan / accept-edits / dangerously-skip + summarize -> silent
      const noAutoFixture = createGitRepoFixture({ defaultBranch: "main" });
      writeFileSync(
        path.join(noAutoFixture.cloneDir, "AGENTS.md"),
        "# Untracked\n"
      );

      const noAutoPipelines: HopperConfig["pipelines"] = {
        implement: {
          conversation: "isolated",
          steps: [
            {
              name: "Plan",
              type: "prompt",
              model: "gemini-4-hydrogen-low",
              permissions: "plan",
              timeoutSeconds: 30,
              prompt: { source: "inline", text: "Plan #{{issue.number}}" },
              addToContext: {
                mode: "summarize",
                model: "gemini-4-hydrogen-low",
                timeoutSeconds: 30,
              },
            },
            {
              name: "Edit",
              type: "prompt",
              model: "gemini-4-hydrogen-low",
              permissions: "accept-edits",
              timeoutSeconds: 30,
              prompt: { source: "inline", text: "Edit #{{issue.number}}" },
              addToContext: { mode: "none" },
            },
            {
              name: "Ship",
              type: "prompt",
              model: "gemini-4-hydrogen-low",
              permissions: "dangerously-skip",
              timeoutSeconds: 30,
              prompt: { source: "inline", text: "Ship #{{issue.number}}" },
              addToContext: { mode: "none" },
            },
          ],
        },
      };

      const noAutoOutcome = await runShadowingScenario({
        fixture: noAutoFixture,
        pipelines: noAutoPipelines,
        acpTurnCount: 3,
        printTurnCount: 1,
        issueNumber: 66,
      });

      expect(noAutoOutcome.exitCode).toBe(0);
      expect(noAutoOutcome.stderrText).not.toContain("shadow");
      expect(noAutoOutcome.stderrText).not.toContain("agy 1.6.5");
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "emits the startup notice during worktree attachment (--resume) when main checkout diverges and Pipeline has an auto turn",
    async () => {
      const fixture = createGitRepoFixture({ defaultBranch: "main" });

      const pipelines: HopperConfig["pipelines"] = {
        implement: {
          conversation: "isolated",
          steps: [
            {
              name: "Step1",
              type: "prompt",
              model: "gemini-4-hydrogen-low",
              permissions: "auto",
              timeoutSeconds: 30,
              prompt: { source: "inline", text: "Step 1 #{{issue.number}}" },
              addToContext: { mode: "none" },
            },
            {
              name: "Step2",
              type: "prompt",
              model: "gemini-4-hydrogen-low",
              permissions: "auto",
              timeoutSeconds: 30,
              prompt: { source: "inline", text: "Step 2 #{{issue.number}}" },
              addToContext: { mode: "none" },
            },
          ],
        },
      };

      writeHopperConfig(fixture.cloneDir, makeWorktreeConfig(), pipelines);

      const store = createRunStore({
        dbPath: path.join(fixture.rootDir, "runs-attach.db"),
      });

      try {
        // First run: Step1 succeeds, Step2 fails -> worktree preserved
        const harness1 = createFakeAgyHarness({
          acpTurns: [
            { sessionId: "sess-r1", finalChunks: ["Step 1 ok."] },
            { sessionId: "sess-r2", exitCode: 1, stderr: "boom" },
          ],
        });

        activeHarnesses.push(harness1);

        const fake1 = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { ...harness1.env(), XDG_STATE_HOME: fixture.xdgStateHome },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(67),
              }),
          },
          agy: {
            readiness: makeReadyAgyReadiness(),
            transport: createAgyTurnTransport(),
          },
          shell: { runCommandProcess: defaultShellCommandProcessRunner },
          store: { kind: "borrowed", store },
        });

        const firstRes = await executeIssue(["67"], { yes: true }, fake1.host);
        expect(firstRes.exitCode).toBe(1);
        expect(fake1.stderrLines.join("\n")).not.toContain("shadow");

        // Now introduce a customization divergence in <main-repo> before resuming
        writeFileSync(path.join(fixture.cloneDir, "AGENTS.md"), "# Diverged\n");

        const [firstRun] = store.listRuns();
        expect(firstRun?.worktreePath).toBeTruthy();

        const harness2 = createFakeAgyHarness({
          acpTurns: [{ sessionId: "sess-r2-ok", finalChunks: ["Step 2 ok."] }],
        });

        activeHarnesses.push(harness2);

        const fake2 = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { ...harness2.env(), XDG_STATE_HOME: fixture.xdgStateHome },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(67),
              }),
          },
          agy: {
            readiness: makeReadyAgyReadiness(),
            transport: createAgyTurnTransport(),
          },
          shell: { runCommandProcess: defaultShellCommandProcessRunner },
          store: { kind: "borrowed", store },
        });

        const resumeRes = await executeIssue(
          ["67"],
          { yes: true, resume: true },
          fake2.host
        );

        expect(resumeRes.exitCode).toBe(0);
        expect(fake2.stderrLines.join("\n")).toContain("agy 1.6.5");
        expect(fake2.stderrLines.join("\n")).toContain("--add-dir");
        expect(fake2.stderrLines.join("\n")).toContain("shadow");
        expect(fake2.stderrLines.join("\n")).toContain("AGENTS.md");

        const resumedRun = store
          .listRuns()
          .find((run) => run.id !== firstRun?.id);

        expect(resumedRun?.resumedFromRunId).toBe(firstRun?.id ?? null);
        expect(resumedRun?.worktreePath).toBe(firstRun?.worktreePath ?? null);
      } finally {
        store.close();
      }
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );
});
