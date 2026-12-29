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
import { resolveWorktreesRootDir } from "./workspace.ts";

const TEST_REPO = { owner: "acme", repo: "widgets" } as const;

const TEST_AUTH: ResolvedGitHubAuth = {
  kind: "token",
  token: "ghp_test",
  source: "gh-token-env",
};

const tempDirs: string[] = [];
const activeHarnesses: FakeAgyHarness[] = [];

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
  it("provisions a detached-HEAD worktree at origin/main with 0o700 state dirs, passes worktree cwd/env/--add-dir to command + agy turns, records main projectRoot in Run Store, and tears down on completion", async () => {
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

    writeHopperConfig(
      fixture.cloneDir,
      {
        mode: "worktree",
        baseBranch: { mode: "auto" },
        copyFiles: [],
        setup: { mode: "none" },
      },
      {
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
        statSync(path.join(fixture.xdgStateHome, "hopper", "worktrees")).mode %
        0o1000;

      const repoDirMode = statSync(expectedWorktreesPrefix).mode % 0o1000;

      expect(stateDirMode).toBe(0o700);
      expect(worktreesDirMode).toBe(0o700);
      expect(repoDirMode).toBe(0o700);

      // Verify agy acp and agy summarize received worktree cwd and --add-dir <gitCommonDir>
      const invocations = harness
        .readTranscript()
        .filter(
          (entry) =>
            entry.kind === "invocation" &&
            (entry.mode === "acp" || entry.mode === "print")
        );

      expect(invocations).toHaveLength(2);

      for (const invocation of invocations) {
        expect(invocation.cwd).toBe(cmdCwd ?? "");
        expect(invocation.args).toContain("--add-dir");
        expect(invocation.args).toContain(fixture.gitCommonDir);
      }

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
  });

  it("preserves the worktree when --keep-worktree is passed and prints removal hint", async () => {
    const fixture = createGitRepoFixture({ defaultBranch: "main" });

    writeHopperConfig(
      fixture.cloneDir,
      {
        mode: "worktree",
        baseBranch: { mode: "auto" },
        copyFiles: [],
        setup: { mode: "none" },
      },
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
  });

  it("resolves non-main default branch (master) from origin/HEAD", async () => {
    const fixture = createGitRepoFixture({ defaultBranch: "master" });
    const captureFile = path.join(fixture.rootDir, "branch-capture.txt");

    writeHopperConfig(
      fixture.cloneDir,
      {
        mode: "worktree",
        baseBranch: { mode: "auto" },
        copyFiles: [],
        setup: { mode: "none" },
      },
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
  });

  it("falls back to GitHub default branch and then main when origin/HEAD is unset", async () => {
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
      {
        mode: "worktree",
        baseBranch: { mode: "auto" },
        copyFiles: [],
        setup: { mode: "none" },
      },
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

      const result = await executeIssue(["2"], { yes: true }, fakeDevelop.host);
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
      {
        mode: "worktree",
        baseBranch: { mode: "auto" },
        copyFiles: [],
        setup: { mode: "none" },
      },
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
  });

  it("supports explicit baseBranch.mode branch and fails fast when git fetch fails", async () => {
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
      {
        mode: "worktree",
        baseBranch: { mode: "branch", name: "release/v2" },
        copyFiles: [],
        setup: { mode: "none" },
      },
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
        {
          mode: "worktree",
          baseBranch: { mode: "branch", name: "does-not-exist" },
          copyFiles: [],
          setup: { mode: "none" },
        },
        makeCommandOnlyPipeline(`touch "${stepRanMarker}"`)
      );

      const failResult = await executeIssue(["4"], { yes: true }, fake.host);
      expect(failResult.exitCode).toBe(1);
      expect(existsSync(stepRanMarker)).toBe(false);
    } finally {
      store.close();
    }
  });

  it("snapshots config and prompt files from a dirty main checkout without leaking dirty or untracked files into the worktree", async () => {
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
      {
        mode: "worktree",
        baseBranch: { mode: "auto" },
        copyFiles: [],
        setup: { mode: "none" },
      },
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
  });

  it("rebases sequential hopper flow Runs onto the latest origin/<base> commit and records main projectRoot in Run Store", async () => {
    const fixture = createGitRepoFixture({ defaultBranch: "main" });
    const logFile = path.join(fixture.rootDir, "flow-log.txt");

    // Step 1 on issue #10 pushes a new commit to origin/main; issue #11 verifies it starts from that commit.
    writeHopperConfig(
      fixture.cloneDir,
      {
        mode: "worktree",
        baseBranch: { mode: "auto" },
        copyFiles: [],
        setup: { mode: "none" },
      },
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
  });

  it("copies present copyFiles before setup, skips missing entries with a notice, and rejects symlink escapes", async () => {
    const fixture = createGitRepoFixture({ defaultBranch: "main" });

    writeFileSync(path.join(fixture.cloneDir, ".env"), "SECRET_KEY=ok\n");
    mkdirSync(path.join(fixture.cloneDir, "config"), { recursive: true });
    writeFileSync(
      path.join(fixture.cloneDir, "config", "local.json"),
      '{"ok":true}\n'
    );

    const setupCapture = path.join(fixture.rootDir, "setup-saw.txt");

    writeHopperConfig(
      fixture.cloneDir,
      {
        mode: "worktree",
        baseBranch: { mode: "auto" },
        copyFiles: [".env", "config/local.json", ".env.missing"],
        setup: {
          mode: "command",
          command: `printf '%s|%s|%s' "$(cat .env)" "$(cat config/local.json)" "$HOPPER_WORKSPACE_MODE:$HOPPER_BASE_BRANCH" > "${setupCapture}"`,
          timeoutSeconds: 30,
        },
      },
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
        {
          mode: "worktree",
          baseBranch: { mode: "auto" },
          copyFiles: [".env", "escape-link"],
          setup: { mode: "none" },
        },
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
  });

  it("aborts before Step 1 on setup command non-zero exit, timeout, and AbortSignal cancellation", async () => {
    const fixture = createGitRepoFixture({ defaultBranch: "main" });
    const stepRan = path.join(fixture.rootDir, "setup-fail-step.txt");

    const store = createRunStore({
      dbPath: path.join(fixture.rootDir, "runs.db"),
    });

    try {
      // 1. Non-zero exit
      writeHopperConfig(
        fixture.cloneDir,
        {
          mode: "worktree",
          baseBranch: { mode: "auto" },
          copyFiles: [],
          setup: {
            mode: "command",
            command: "echo 'setup broke' >&2 && exit 7",
            timeoutSeconds: 30,
          },
        },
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

      const failRes = await executeIssue(["30"], { yes: true }, fakeFail.host);
      expect(failRes.exitCode).toBe(1);
      expect(existsSync(stepRan)).toBe(false);
      expect(listRepoWorktrees(fixture.xdgStateHome)).toEqual([]);

      // 2. Timeout
      writeHopperConfig(
        fixture.cloneDir,
        {
          mode: "worktree",
          baseBranch: { mode: "auto" },
          copyFiles: [],
          setup: {
            mode: "command",
            command: "sleep 5",
            timeoutSeconds: 1,
          },
        },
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
        {
          mode: "worktree",
          baseBranch: { mode: "auto" },
          copyFiles: [],
          setup: {
            mode: "command",
            command: "sleep 10",
            timeoutSeconds: 30,
          },
        },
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
        shell: { runCommandProcess: defaultShellCommandProcessRunner },
        store: { kind: "borrowed", store },
      });

      const timer = setTimeout(() => {
        abortController.abort();
      }, 250);

      const cancelRes = await executeIssue(
        ["31"],
        { yes: true },
        fakeCancel.host
      );

      clearTimeout(timer);

      expect(cancelRes.exitCode).toBe(130);
      expect(existsSync(stepRan)).toBe(false);
      expect(listRepoWorktrees(fixture.xdgStateHome)).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("overrides workspace.mode worktree with --in-place, skips worktree creation, and omits --add-dir from agy", async () => {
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
      {
        mode: "worktree",
        baseBranch: { mode: "auto" },
        copyFiles: [],
        setup: { mode: "command", command: "exit 99", timeoutSeconds: 10 },
      },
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
  });
});
