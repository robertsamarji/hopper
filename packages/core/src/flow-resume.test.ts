import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { defaultShellCommandProcessRunner } from "./command-runner.ts";
import type { OpenRepositoryIssue } from "./flow-filter.ts";
import { executeFlow } from "./flow.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import { HOPPER_CONFIG_VERSION } from "./hopper-config-schema.ts";
import type { HopperConfig } from "./hopper-config-schema.ts";
import type { RunConfirmPrompt, RunHostOverrides } from "./run-host.ts";
import { createRunStore, RunStoreError } from "./run-store.ts";
import { createFakeRunHost } from "./testing/fake-run-host.ts";
import { WORKTREE_INTEGRATION_TEST_TIMEOUT_MS } from "./testing/worktree-test-timeouts.ts";

const TEST_REPO = { owner: "acme", repo: "hopper" } as const;

const TEST_AUTH: ResolvedGitHubAuth = {
  kind: "token",
  token: "ghp_test_token_123",
  source: "hopper-env",
};

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);

  return realpathSync(dir);
};

afterEach(() => {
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

const createGitRepoFixture = () => {
  const rootDir = makeTempDir("hopper-flow-resume-git-");
  const bareOriginDir = path.join(rootDir, "origin.git");
  const seedDir = path.join(rootDir, "seed");
  const cloneDir = path.join(rootDir, "repo");
  const xdgStateHome = path.join(rootDir, "xdg-state");

  mkdirSync(bareOriginDir, { recursive: true });
  mkdirSync(seedDir, { recursive: true });

  runGitSync(bareOriginDir, ["init", "--bare", "-b", "main"]);
  runGitSync(seedDir, ["init", "-b", "main"]);
  writeFileSync(path.join(seedDir, "README.md"), "# main\n");
  runGitSync(seedDir, ["add", "README.md"]);
  runGitSync(seedDir, ["commit", "-m", "initial commit"]);
  runGitSync(seedDir, ["remote", "add", "origin", bareOriginDir]);
  runGitSync(seedDir, ["push", "-u", "origin", "main"]);
  runGitSync(bareOriginDir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  runGitSync(rootDir, ["clone", bareOriginDir, cloneDir]);

  return { rootDir, bareOriginDir, cloneDir, xdgStateHome };
};

const BASE_FLOW_CONFIG: HopperConfig["flow"] = {
  includeLabels: { mode: "match-all", labels: ["ready"] },
  excludeLabels: { mode: "any", labels: ["blocked"] },
  skipParentIssues: true,
  skipBlockedIssues: true,
  skipIssuesWithOpenPr: true,
  excludeIssueTypes: { mode: "any", types: ["Epic"] },
};

const TWO_STEP_IN_PLACE_CONFIG: HopperConfig = {
  version: HOPPER_CONFIG_VERSION,
  defaultPipeline: "ci",
  workspace: { mode: "in-place" },
  flow: BASE_FLOW_CONFIG,
  pipelines: {
    ci: {
      conversation: "isolated",
      steps: [
        {
          name: "step1",
          type: "command",
          command: "echo step1-{{issue.number}}",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
        {
          name: "step2",
          type: "command",
          command: "echo step2-{{issue.number}}",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
      ],
    },
    alt: {
      conversation: "isolated",
      steps: [
        {
          name: "only",
          type: "command",
          command: "echo alt-{{issue.number}}",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
      ],
    },
  },
};

const makeOpenIssue = (
  number: number,
  overrides: Partial<OpenRepositoryIssue> = {}
): OpenRepositoryIssue => ({
  number,
  title: `Issue ${number}`,
  url: `https://github.com/acme/hopper/issues/${number}`,
  labels: ["ready"],
  issueType: "Task",
  subIssuesSummary: { total: 0 },
  issueDependenciesSummary: { blockedBy: 0 },
  openPullRequestCount: 0,
  ...overrides,
});

const makeIssueContext = (
  number: number,
  overrides: Partial<GitHubIssueContext["issue"]> = {}
): GitHubIssueContext => ({
  issue: {
    number,
    url: `https://github.com/acme/hopper/issues/${number}`,
    title: `Issue ${number}`,
    state: "OPEN",
    issueType: "Task",
    subIssuesSummary: { total: 0 },
    issueDependenciesSummary: { blockedBy: 0 },
    openPullRequestCount: 0,
    labels: ["ready"],
    body: `Body for #${number}`,
    comments: [],
    ...overrides,
  },
  parent: null,
});

const createTempProject = (config: HopperConfig): string => {
  const dir = makeTempDir("hopper-flow-resume-");
  writeFileSync(
    path.join(dir, "hopper.json"),
    JSON.stringify(config, null, 2),
    "utf-8"
  );

  return dir;
};

const createHarness = (
  config: HopperConfig = TWO_STEP_IN_PLACE_CONFIG,
  overrides: RunHostOverrides = {},
  existingDir?: string
) => {
  const cwd = existingDir ?? createTempProject(config);

  if (existingDir !== undefined) {
    writeFileSync(
      path.join(cwd, "hopper.json"),
      JSON.stringify(config, null, 2),
      "utf-8"
    );
  }

  const storePath = path.join(cwd, "runs.db");
  let tick = 0;

  const runStore = createRunStore({
    dbPath: storePath,
    now: () => {
      const current = tick;
      tick += 1;

      return new Date(Date.UTC(2026, 4, 1, 10, 0, current));
    },
  });

  let flowSeq = 0;

  const fake = createFakeRunHost({
    cwd,
    env: overrides.env ?? {},
    homeDir: overrides.homeDir,
    credentialsFilePath: overrides.credentialsFilePath,
    tty: {
      stdinIsTTY: true,
      stdoutIsTTY: false,
      ...overrides.tty,
    },
    signals: overrides.signals,
    clock: {
      now: () => {
        const current = tick;
        tick += 1;

        return new Date(Date.UTC(2026, 4, 1, 10, 0, current));
      },
      generateFlowId: () => {
        flowSeq += 1;

        return `flow-20260501-100000-00000${flowSeq}`;
      },
      ...overrides.clock,
    },
    github: {
      detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
      resolveAuth: async () => await Promise.resolve(TEST_AUTH),
      fetchOpenIssues: async () =>
        await Promise.resolve({
          ok: true,
          issues: [makeOpenIssue(1), makeOpenIssue(2), makeOpenIssue(3)],
        }),
      fetchIssueContext: async ({ issueNumber }) =>
        await Promise.resolve({
          ok: true,
          context: makeIssueContext(issueNumber),
        }),
      ...overrides.github,
    },
    agy: overrides.agy,
    shell: {
      runCommandProcess: async (command) =>
        await Promise.resolve({
          status: "exited",
          exitCode: 0,
          stdout: `${command}\n`,
          stderr: "",
        }),
      ...overrides.shell,
    },
    store: overrides.store ?? { kind: "borrowed", store: runStore },
  });

  return {
    cwd,
    storePath,
    stdoutLines: fake.stdoutLines,
    stderrLines: fake.stderrLines,
    runStore,
    host: fake.host,
  };
};

describe("hopper flow --resume flag validation and Run Store checks", () => {
  it("fails fast when --flow, --run, or --from-step is passed without --resume", async () => {
    const { stderrLines, runStore, host } = createHarness();

    try {
      const r1 = await executeFlow([], { flow: "flow-1" }, host);
      expect(r1.exitCode).toBe(1);
      expect(stderrLines.join("\n")).toContain(
        "Option --flow requires --resume."
      );

      stderrLines.length = 0;
      const r2 = await executeFlow([], { run: "run-1" }, host);
      expect(r2.exitCode).toBe(1);
      expect(stderrLines.join("\n")).toContain(
        "Option --run requires --resume."
      );

      stderrLines.length = 0;
      const r3 = await executeFlow([], { fromStep: "step2" }, host);
      expect(r3.exitCode).toBe(1);
      expect(stderrLines.join("\n")).toContain(
        "Option --from-step requires --resume."
      );
    } finally {
      runStore.close();
    }
  });

  it("fails fast when the Run Store is unavailable on --resume", async () => {
    const { stderrLines, runStore, host } = createHarness(
      TWO_STEP_IN_PLACE_CONFIG,
      {
        store: {
          kind: "owned",
          open: () => {
            throw new RunStoreError(
              "/tmp/corrupt.db",
              "corrupt-database",
              "Run Store is corrupted."
            );
          },
        },
      }
    );

    try {
      const result = await executeFlow([], { resume: true, yes: true }, host);

      expect(result.exitCode).toBe(1);
      expect(stderrLines.join("\n")).toContain(
        "Cannot resume Flow because the Run Store is unavailable (corrupt-database)"
      );
    } finally {
      runStore.close();
    }
  });

  it("fails fast when no incomplete Flow exists for the current repository", async () => {
    const { stderrLines, runStore, host } = createHarness();

    try {
      const result = await executeFlow([], { resume: true, yes: true }, host);

      expect(result.exitCode).toBe(1);
      expect(stderrLines.join("\n")).toContain(
        "No incomplete Flow found for acme/hopper."
      );
    } finally {
      runStore.close();
    }
  });
});

describe("hopper flow --resume selection, pipeline/workspace compatibility, and continuation", () => {
  it("auto-selects latest incomplete Flow, reuses flow_id, skips succeeded issues, resumes multi-failure Runs in order, and continues remaining open issues", async () => {
    const executedCommands: string[] = [];
    let failStep2For2And3 = true;

    const { cwd, runStore } = createHarness(TWO_STEP_IN_PLACE_CONFIG);

    try {
      // Initial Flow with --continue-on-error and --limit 3:
      // #1 succeeds, #2 fails at step2, #3 fails at step2, #4 not reached.
      let generateFlowIdCalls = 0;
      let clockTick = 0;

      const nextNow = () => {
        const current = clockTick;
        clockTick += 1;

        return new Date(Date.UTC(2026, 4, 1, 10, 0, current));
      };

      const host1 = createFakeRunHost({
        cwd,
        tty: { stdinIsTTY: false, stdoutIsTTY: false },
        clock: {
          now: nextNow,
          generateFlowId: () => {
            generateFlowIdCalls += 1;

            return "flow-20260501-100000-orig01";
          },
        },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchOpenIssues: async () =>
            await Promise.resolve({
              ok: true,
              issues: [
                makeOpenIssue(1),
                makeOpenIssue(2),
                makeOpenIssue(3),
                makeOpenIssue(4),
              ],
            }),
          fetchIssueContext: async ({ issueNumber }) =>
            await Promise.resolve({
              ok: true,
              context: makeIssueContext(issueNumber),
            }),
        },
        shell: {
          runCommandProcess: async (command) => {
            executedCommands.push(command);

            if (
              failStep2For2And3 &&
              (command === "echo step2-2" || command === "echo step2-3")
            ) {
              return await Promise.resolve({
                status: "exited",
                exitCode: 1,
                stdout: "",
                stderr: "transient failure",
              });
            }

            return await Promise.resolve({
              status: "exited",
              exitCode: 0,
              stdout: `${command}\n`,
              stderr: "",
            });
          },
        },
        store: { kind: "borrowed", store: runStore },
      });

      const initialResult = await executeFlow(
        [],
        { yes: true, continueOnError: true, limit: "3" },
        host1.host
      );

      expect(initialResult.exitCode).toBe(1);
      expect(generateFlowIdCalls).toBe(1);
      expect(executedCommands).toEqual([
        "echo step1-1",
        "echo step2-1",
        "echo step1-2",
        "echo step2-2",
        "echo step1-3",
        "echo step2-3",
      ]);

      // Now fix step2 and change defaultPipeline to "alt" to prove --resume defaults to Flow's "ci" pipeline.
      failStep2For2And3 = false;
      executedCommands.length = 0;

      writeFileSync(
        path.join(cwd, "hopper.json"),
        JSON.stringify(
          { ...TWO_STEP_IN_PLACE_CONFIG, defaultPipeline: "alt" },
          null,
          2
        ),
        "utf-8"
      );

      const host2 = createFakeRunHost({
        cwd,
        tty: { stdinIsTTY: false, stdoutIsTTY: false },
        clock: {
          now: nextNow,
          generateFlowId: () => {
            generateFlowIdCalls += 1;

            return "flow-should-not-be-used";
          },
        },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchOpenIssues: async () =>
            await Promise.resolve({
              ok: true,
              issues: [
                makeOpenIssue(1),
                makeOpenIssue(2),
                makeOpenIssue(3),
                makeOpenIssue(4),
              ],
            }),
          fetchIssueContext: async ({ issueNumber }) =>
            await Promise.resolve({
              ok: true,
              context: makeIssueContext(issueNumber),
            }),
        },
        shell: {
          runCommandProcess: async (command) => {
            executedCommands.push(command);

            return await Promise.resolve({
              status: "exited",
              exitCode: 0,
              stdout: `${command}\n`,
              stderr: "",
            });
          },
        },
        store: { kind: "borrowed", store: runStore },
      });

      const resumeResult = await executeFlow(
        [],
        { resume: true, yes: true },
        host2.host
      );

      expect(resumeResult.exitCode).toBe(0);
      // Original flow_id was reused without generating a new one.
      expect(generateFlowIdCalls).toBe(1);
      // #1 skipped (already succeeded); #2 and #3 resumed from step2; #4 ran from step1.
      expect(executedCommands).toEqual([
        "echo step2-2",
        "echo step2-3",
        "echo step1-4",
        "echo step2-4",
      ]);

      const flowRuns = runStore.listRunsForFlow("flow-20260501-100000-orig01");
      expect(flowRuns).toHaveLength(6);
      expect(
        flowRuns.every((r) => r.flowId === "flow-20260501-100000-orig01")
      ).toBe(true);
      expect(flowRuns.map((r) => `${r.issue.number}:${r.status}`)).toEqual([
        "1:succeeded",
        "2:failed",
        "3:failed",
        "2:succeeded",
        "3:succeeded",
        "4:succeeded",
      ]);

      // Flow is now completely resolved.
      expect(runStore.findLatestIncompleteFlowId("acme/hopper")).toBeNull();
    } finally {
      runStore.close();
    }
  });

  it("loads a specific older Flow when --flow <flow-id> is passed and rejects conflicting --pipeline", async () => {
    const { cwd, runStore } = createHarness(TWO_STEP_IN_PLACE_CONFIG);

    try {
      // Seed two incomplete Flows: older-flow (issue #10) and newer-flow (issue #20).
      const olderRun = runStore.createRun({
        repo: "acme/hopper",
        projectRoot: cwd,
        pipelineName: "ci",
        conversation: "isolated",
        trigger: "flow",
        flowId: "flow-older",
        workspace: { mode: "in-place" },
        issue: {
          number: 10,
          title: "Issue 10",
          url: "https://github.com/acme/hopper/issues/10",
          labels: ["ready"],
          issueType: "Task",
          parentNumber: null,
        },
      });

      runStore.completeRun(olderRun.id, {
        status: "failed",
        finishedAt: "2026-05-01T10:01:00.000Z",
        durationMs: 1000,
        failure: {
          kind: "command-step-failed",
          stepName: "step2",
          message: "boom",
        },
      });

      const newerRun = runStore.createRun({
        repo: "acme/hopper",
        projectRoot: cwd,
        pipelineName: "ci",
        conversation: "isolated",
        trigger: "flow",
        flowId: "flow-newer",
        workspace: { mode: "in-place" },
        issue: {
          number: 20,
          title: "Issue 20",
          url: "https://github.com/acme/hopper/issues/20",
          labels: ["ready"],
          issueType: "Task",
          parentNumber: null,
        },
      });

      runStore.completeRun(newerRun.id, {
        status: "failed",
        finishedAt: "2026-05-01T10:05:00.000Z",
        durationMs: 1000,
        failure: {
          kind: "command-step-failed",
          stepName: "step2",
          message: "boom",
        },
      });

      const commands: string[] = [];

      const fake = createFakeRunHost({
        cwd,
        tty: { stdinIsTTY: false, stdoutIsTTY: false },
        clock: {
          now: () => new Date(Date.UTC(2026, 4, 1, 10, 10, 0)),
        },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchOpenIssues: async () =>
            await Promise.resolve({ ok: true, issues: [] }),
          fetchIssueContext: async ({ issueNumber }) =>
            await Promise.resolve({
              ok: true,
              context: makeIssueContext(issueNumber),
            }),
        },
        shell: {
          runCommandProcess: async (command) => {
            commands.push(command);

            return await Promise.resolve({
              status: "exited",
              exitCode: 0,
              stdout: `${command}\n`,
              stderr: "",
            });
          },
        },
        store: { kind: "borrowed", store: runStore },
      });

      // Conflicting --pipeline fails fast.
      const badPipeline = await executeFlow(
        [],
        { resume: true, flow: "flow-older", pipeline: "alt", yes: true },
        fake.host
      );

      expect(badPipeline.exitCode).toBe(1);
      expect(fake.stderrLines.join("\n")).toContain(
        'Cannot override --pipeline to "alt" when resuming Flow flow-older'
      );

      // Explicit --flow flow-older resumes issue #10 under flow-older.
      const okResult = await executeFlow(
        [],
        { resume: true, flow: "flow-older", yes: true },
        fake.host
      );

      expect(okResult.exitCode).toBe(0);
      expect(commands).toEqual(["echo step2-10"]);
      expect(
        runStore.listRunsForFlow("flow-older").map((r) => r.status)
      ).toEqual(["failed", "succeeded"]);
      // flow-newer remains untouched.
      expect(
        runStore.listRunsForFlow("flow-newer").map((r) => r.status)
      ).toEqual(["failed"]);
    } finally {
      runStore.close();
    }
  });
});

describe("hopper flow --resume --from-step and --run disambiguation", () => {
  it("requires --run when multiple unresolved Runs exist, validates --run membership, and applies --from-step only to the targeted Run", async () => {
    const { cwd, runStore } = createHarness(TWO_STEP_IN_PLACE_CONFIG);

    try {
      const runA = runStore.createRun({
        repo: "acme/hopper",
        projectRoot: cwd,
        pipelineName: "ci",
        conversation: "isolated",
        trigger: "flow",
        flowId: "flow-multi",
        workspace: { mode: "in-place" },
        issue: {
          number: 5,
          title: "Issue 5",
          url: "https://github.com/acme/hopper/issues/5",
          labels: ["ready"],
          issueType: "Task",
          parentNumber: null,
        },
      });

      runStore.completeRun(runA.id, {
        status: "failed",
        finishedAt: "2026-05-01T10:01:00.000Z",
        durationMs: 1000,
        failure: {
          kind: "command-step-failed",
          stepName: "step2",
          message: "failed step2",
        },
      });

      const runB = runStore.createRun({
        repo: "acme/hopper",
        projectRoot: cwd,
        pipelineName: "ci",
        conversation: "isolated",
        trigger: "flow",
        flowId: "flow-multi",
        workspace: { mode: "in-place" },
        issue: {
          number: 6,
          title: "Issue 6",
          url: "https://github.com/acme/hopper/issues/6",
          labels: ["ready"],
          issueType: "Task",
          parentNumber: null,
        },
      });

      runStore.completeRun(runB.id, {
        status: "failed",
        finishedAt: "2026-05-01T10:02:00.000Z",
        durationMs: 1000,
        failure: {
          kind: "command-step-failed",
          stepName: "step2",
          message: "failed step2",
        },
      });

      const unrelatedRun = runStore.createRun({
        repo: "acme/hopper",
        projectRoot: cwd,
        pipelineName: "ci",
        conversation: "isolated",
        trigger: "issue",
        workspace: { mode: "in-place" },
        issue: {
          number: 99,
          title: "Issue 99",
          url: "https://github.com/acme/hopper/issues/99",
          labels: ["ready"],
          issueType: "Task",
          parentNumber: null,
        },
      });

      runStore.completeRun(unrelatedRun.id, {
        status: "failed",
        finishedAt: "2026-05-01T10:03:00.000Z",
        durationMs: 1000,
        failure: {
          kind: "command-step-failed",
          stepName: "step2",
          message: "failed step2",
        },
      });

      const commands: string[] = [];

      const fake = createFakeRunHost({
        cwd,
        tty: { stdinIsTTY: false, stdoutIsTTY: false },
        clock: {
          now: () => new Date(Date.UTC(2026, 4, 1, 10, 10, 0)),
        },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchOpenIssues: async () =>
            await Promise.resolve({
              ok: true,
              issues: [makeOpenIssue(7)],
            }),
          fetchIssueContext: async ({ issueNumber }) =>
            await Promise.resolve({
              ok: true,
              context: makeIssueContext(issueNumber),
            }),
        },
        shell: {
          runCommandProcess: async (command) => {
            commands.push(command);

            return await Promise.resolve({
              status: "exited",
              exitCode: 0,
              stdout: `${command}\n`,
              stderr: "",
            });
          },
        },
        store: { kind: "borrowed", store: runStore },
      });

      // 1. Omitting --run with multiple unresolved Runs fails fast.
      const ambiguous = await executeFlow(
        [],
        { resume: true, fromStep: "step1", yes: true },
        fake.host
      );

      expect(ambiguous.exitCode).toBe(1);
      expect(fake.stderrLines.join("\n")).toContain("Pass --run <run-id>");

      // 2. Passing --run from outside the Flow fails fast.
      fake.stderrLines.length = 0;

      const wrongFlow = await executeFlow(
        [],
        { resume: true, run: unrelatedRun.id, fromStep: "step1", yes: true },
        fake.host
      );

      expect(wrongFlow.exitCode).toBe(1);
      expect(fake.stderrLines.join("\n")).toContain(
        `Run ${unrelatedRun.id} does not belong to Flow flow-multi.`
      );

      // 3. Targeting runB with --from-step step1 replays ONLY runB from step1,
      // while runA resumes at its automatic step2, and new issue #7 starts at step1.
      const okResult = await executeFlow(
        [],
        { resume: true, run: runB.id, fromStep: "step1", yes: true },
        fake.host
      );

      expect(okResult.exitCode).toBe(0);
      expect(commands).toEqual([
        "echo step2-5",
        "echo step1-6",
        "echo step2-6",
        "echo step1-7",
        "echo step2-7",
      ]);
    } finally {
      runStore.close();
    }
  });
});

describe("hopper flow --resume drift checks, dry-run, confirmation preview, limit, and error semantics", () => {
  it("skips closed or drifted resumed Runs with drift skip notices and continues to remaining eligible open issues", async () => {
    const { cwd, runStore } = createHarness(TWO_STEP_IN_PLACE_CONFIG);

    try {
      const r1 = runStore.createRun({
        repo: "acme/hopper",
        projectRoot: cwd,
        pipelineName: "ci",
        conversation: "isolated",
        trigger: "flow",
        flowId: "flow-drift",
        workspace: { mode: "in-place" },
        issue: {
          number: 11,
          title: "Closed Issue 11",
          url: "https://github.com/acme/hopper/issues/11",
          labels: ["ready"],
          issueType: "Task",
          parentNumber: null,
        },
      });

      runStore.completeRun(r1.id, {
        status: "failed",
        finishedAt: "2026-05-01T10:01:00.000Z",
        durationMs: 1000,
        failure: {
          kind: "command-step-failed",
          stepName: "step2",
          message: "boom",
        },
      });

      const r2 = runStore.createRun({
        repo: "acme/hopper",
        projectRoot: cwd,
        pipelineName: "ci",
        conversation: "isolated",
        trigger: "flow",
        flowId: "flow-drift",
        workspace: { mode: "in-place" },
        issue: {
          number: 12,
          title: "Blocked Issue 12",
          url: "https://github.com/acme/hopper/issues/12",
          labels: ["ready"],
          issueType: "Task",
          parentNumber: null,
        },
      });

      runStore.completeRun(r2.id, {
        status: "interrupted",
        finishedAt: "2026-05-01T10:02:00.000Z",
        durationMs: 1000,
      });

      const commands: string[] = [];

      const fake = createFakeRunHost({
        cwd,
        tty: { stdinIsTTY: false, stdoutIsTTY: false },
        clock: {
          now: () => new Date(Date.UTC(2026, 4, 1, 10, 10, 0)),
        },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchOpenIssues: async () =>
            await Promise.resolve({
              ok: true,
              issues: [makeOpenIssue(13)],
            }),
          fetchIssueContext: async ({ issueNumber }) => {
            if (issueNumber === 11) {
              return await Promise.resolve({
                ok: true,
                context: makeIssueContext(11, {
                  title: "Closed Issue 11",
                  state: "CLOSED",
                }),
              });
            }

            if (issueNumber === 12) {
              return await Promise.resolve({
                ok: true,
                context: makeIssueContext(12, {
                  title: "Blocked Issue 12",
                  labels: ["ready", "blocked"],
                }),
              });
            }

            return await Promise.resolve({
              ok: true,
              context: makeIssueContext(issueNumber),
            });
          },
        },
        shell: {
          runCommandProcess: async (command) => {
            commands.push(command);

            return await Promise.resolve({
              status: "exited",
              exitCode: 0,
              stdout: `${command}\n`,
              stderr: "",
            });
          },
        },
        store: { kind: "borrowed", store: runStore },
      });

      const result = await executeFlow(
        [],
        { resume: true, yes: true },
        fake.host
      );

      expect(result.exitCode).toBe(0);
      expect(commands).toEqual(["echo step1-13", "echo step2-13"]);

      const stdout = fake.stdoutLines.join("\n");
      expect(stdout).toContain("– Skipped Issue #11: Closed Issue 11");
      expect(stdout).toContain("– Skipped Issue #12: Blocked Issue 12");
      expect(stdout).toContain("Skipped: 2");
    } finally {
      runStore.close();
    }
  });

  it("renders --dry-run and interactive Resume Flow? confirmation preview with both resumed Runs and remaining eligible issues", async () => {
    const { cwd, runStore } = createHarness(TWO_STEP_IN_PLACE_CONFIG);

    try {
      const priorRun = runStore.createRun({
        repo: "acme/hopper",
        projectRoot: cwd,
        pipelineName: "ci",
        conversation: "isolated",
        trigger: "flow",
        flowId: "flow-preview",
        workspace: { mode: "in-place" },
        issue: {
          number: 21,
          title: "Fix flaky test",
          url: "https://github.com/acme/hopper/issues/21",
          labels: ["ready"],
          issueType: "Task",
          parentNumber: null,
        },
      });

      runStore.completeRun(priorRun.id, {
        status: "failed",
        finishedAt: "2026-05-01T10:01:00.000Z",
        durationMs: 1000,
        failure: {
          kind: "command-step-failed",
          stepName: "step2",
          message: "boom",
        },
      });

      // 1. --dry-run
      const dryFake = createFakeRunHost({
        cwd,
        tty: { stdinIsTTY: false, stdoutIsTTY: false },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchOpenIssues: async () =>
            await Promise.resolve({
              ok: true,
              issues: [
                makeOpenIssue(21, { title: "Fix flaky test" }),
                makeOpenIssue(22, { title: "Add docs" }),
              ],
            }),
        },
        store: { kind: "borrowed", store: runStore },
      });

      const dryResult = await executeFlow(
        [],
        { resume: true, dryRun: true },
        dryFake.host
      );

      expect(dryResult.exitCode).toBe(0);
      const dryOut = dryFake.stdoutLines.join("\n");
      expect(dryOut).toContain("Dry run");
      expect(dryOut).toContain("Flow: flow-preview");
      expect(dryOut).toContain("Runs to resume: 1 Run");
      expect(dryOut).toContain(
        `#21  Fix flaky test  (run ${priorRun.id}, step: step2)`
      );
      expect(dryOut).toContain("Remaining eligible: 1");
      expect(dryOut).toContain("#22  Add docs");
      // Dry run must not persist any new Runs.
      expect(runStore.listRunsForFlow("flow-preview")).toHaveLength(1);

      // 2. Interactive confirmation preview ("Resume Flow?")
      let capturedPromptMessage = "";

      const confirmPrompt: RunConfirmPrompt = {
        confirm: async (message) => {
          capturedPromptMessage = message;

          return await Promise.resolve(false);
        },
      };

      const confirmFake = createFakeRunHost({
        cwd,
        tty: { stdinIsTTY: true, stdoutIsTTY: false, prompt: confirmPrompt },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchOpenIssues: async () =>
            await Promise.resolve({
              ok: true,
              issues: [makeOpenIssue(22, { title: "Add docs" })],
            }),
        },
        store: { kind: "borrowed", store: runStore },
      });

      const confirmResult = await executeFlow(
        [],
        { resume: true },
        confirmFake.host
      );

      expect(confirmResult.exitCode).toBe(0);
      expect(capturedPromptMessage).toBe("Resume Flow?");
      const preview = confirmFake.stderrLines.join("\n");
      expect(preview).toContain("Flow: flow-preview");
      expect(preview).toContain(
        `#21  Fix flaky test  (run ${priorRun.id}, step: step2)`
      );
      expect(preview).toContain("#22  Add docs");
      expect(confirmFake.stdoutLines.join("\n")).toContain("Flow cancelled.");
    } finally {
      runStore.close();
    }
  });

  it("honors --limit across resumed and new Runs and preserves fail-fast vs --continue-on-error semantics", async () => {
    const { cwd, runStore } = createHarness(TWO_STEP_IN_PLACE_CONFIG);

    try {
      const r1 = runStore.createRun({
        repo: "acme/hopper",
        projectRoot: cwd,
        pipelineName: "ci",
        conversation: "isolated",
        trigger: "flow",
        flowId: "flow-limits",
        workspace: { mode: "in-place" },
        issue: {
          number: 31,
          title: "Issue 31",
          url: "https://github.com/acme/hopper/issues/31",
          labels: ["ready"],
          issueType: "Task",
          parentNumber: null,
        },
      });

      runStore.completeRun(r1.id, {
        status: "failed",
        finishedAt: "2026-05-01T10:01:00.000Z",
        durationMs: 1000,
        failure: {
          kind: "command-step-failed",
          stepName: "step2",
          message: "boom",
        },
      });

      const r2 = runStore.createRun({
        repo: "acme/hopper",
        projectRoot: cwd,
        pipelineName: "ci",
        conversation: "isolated",
        trigger: "flow",
        flowId: "flow-limits",
        workspace: { mode: "in-place" },
        issue: {
          number: 32,
          title: "Issue 32",
          url: "https://github.com/acme/hopper/issues/32",
          labels: ["ready"],
          issueType: "Task",
          parentNumber: null,
        },
      });

      runStore.completeRun(r2.id, {
        status: "failed",
        finishedAt: "2026-05-01T10:02:00.000Z",
        durationMs: 1000,
        failure: {
          kind: "command-step-failed",
          stepName: "step2",
          message: "boom",
        },
      });

      // 1. Fail-fast default: #31 fails again -> stops before #32 and #33.
      const commandsFailFast: string[] = [];

      const failFastFake = createFakeRunHost({
        cwd,
        tty: { stdinIsTTY: false, stdoutIsTTY: false },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchOpenIssues: async () =>
            await Promise.resolve({ ok: true, issues: [makeOpenIssue(33)] }),
          fetchIssueContext: async ({ issueNumber }) =>
            await Promise.resolve({
              ok: true,
              context: makeIssueContext(issueNumber),
            }),
        },
        shell: {
          runCommandProcess: async (command) => {
            commandsFailFast.push(command);

            if (command === "echo step2-31") {
              return await Promise.resolve({
                status: "exited",
                exitCode: 1,
                stdout: "",
                stderr: "still broken",
              });
            }

            return await Promise.resolve({
              status: "exited",
              exitCode: 0,
              stdout: `${command}\n`,
              stderr: "",
            });
          },
        },
        store: { kind: "borrowed", store: runStore },
      });

      const failFastResult = await executeFlow(
        [],
        { resume: true, yes: true },
        failFastFake.host
      );

      expect(failFastResult.exitCode).toBe(1);
      expect(commandsFailFast).toEqual(["echo step2-31"]);
      expect(failFastFake.stdoutLines.join("\n")).toContain(
        "(stopped on first failure)"
      );

      // 2. --limit 2 with --continue-on-error: executes #31 (fails) and #32 (succeeds), stops before #33.
      const commandsLimited: string[] = [];

      const limitedFake = createFakeRunHost({
        cwd,
        tty: { stdinIsTTY: false, stdoutIsTTY: false },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchOpenIssues: async () =>
            await Promise.resolve({ ok: true, issues: [makeOpenIssue(33)] }),
          fetchIssueContext: async ({ issueNumber }) =>
            await Promise.resolve({
              ok: true,
              context: makeIssueContext(issueNumber),
            }),
        },
        shell: {
          runCommandProcess: async (command) => {
            commandsLimited.push(command);

            if (command === "echo step2-31") {
              return await Promise.resolve({
                status: "exited",
                exitCode: 1,
                stdout: "",
                stderr: "still broken",
              });
            }

            return await Promise.resolve({
              status: "exited",
              exitCode: 0,
              stdout: `${command}\n`,
              stderr: "",
            });
          },
        },
        store: { kind: "borrowed", store: runStore },
      });

      const limitedResult = await executeFlow(
        [],
        { resume: true, yes: true, continueOnError: true, limit: "2" },
        limitedFake.host
      );

      expect(limitedResult.exitCode).toBe(1);
      expect(commandsLimited).toEqual(["echo step2-31", "echo step2-32"]);
      expect(limitedFake.stdoutLines.join("\n")).toContain(
        "(reached --limit 2)"
      );
    } finally {
      runStore.close();
    }
  });
});

describe("hopper flow --resume with real git worktrees", () => {
  it(
    "reuses preserved worktree on resume, rejects --in-place, cleans up on success, and runs remaining issues in fresh worktrees",
    async () => {
      const fixture = createGitRepoFixture();
      const storePath = path.join(fixture.rootDir, "runs.db");
      const runStore = createRunStore({ dbPath: storePath });

      const worktreeConfig: HopperConfig = {
        version: HOPPER_CONFIG_VERSION,
        defaultPipeline: "wt",
        workspace: {
          mode: "worktree",
          baseBranch: { mode: "branch", name: "main" },
          copyFiles: [],
          setup: { mode: "none" },
          requireCleanExit: false,
          cleanup: "on-success",
        },
        flow: BASE_FLOW_CONFIG,
        pipelines: {
          wt: {
            conversation: "isolated",
            steps: [
              {
                name: "prepare",
                type: "command",
                command: "printf 'from-step-1' > marker.txt",
                timeoutSeconds: 30,
                addToContext: { mode: "none" },
                onSuccess: { action: "continue" },
                onFail: { action: "stop", outcome: "fail" },
              },
              {
                name: "verify",
                type: "command",
                command: "cat marker.txt && rm marker.txt",
                timeoutSeconds: 30,
                addToContext: { mode: "none" },
                onSuccess: { action: "continue" },
                onFail: { action: "stop", outcome: "fail" },
              },
            ],
          },
        },
      };

      writeFileSync(
        path.join(fixture.cloneDir, "hopper.json"),
        JSON.stringify(worktreeConfig, null, 2),
        "utf-8"
      );

      try {
        let failVerifyOnce = true;
        let wtTick = 0;

        const nextWtNow = () => {
          const current = wtTick;
          wtTick += 1;

          return new Date(Date.UTC(2026, 4, 1, 12, 0, current));
        };

        const host1 = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { XDG_STATE_HOME: fixture.xdgStateHome },
          tty: { stdinIsTTY: false, stdoutIsTTY: false },
          clock: {
            now: nextWtNow,
            generateFlowId: () => "flow-20260501-120000-wt0001",
          },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchOpenIssues: async () =>
              await Promise.resolve({
                ok: true,
                issues: [makeOpenIssue(40), makeOpenIssue(41)],
              }),
            fetchIssueContext: async ({ issueNumber }) =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(issueNumber),
              }),
          },
          shell: {
            runCommandProcess: async (command, options) => {
              if (
                command === "cat marker.txt && rm marker.txt" &&
                failVerifyOnce
              ) {
                failVerifyOnce = false;

                return await Promise.resolve({
                  status: "exited",
                  exitCode: 1,
                  stdout: "",
                  stderr: "simulated verify failure",
                });
              }

              return await defaultShellCommandProcessRunner(command, options);
            },
          },
          store: { kind: "borrowed", store: runStore },
        });

        const initialResult = await executeFlow([], { yes: true }, host1.host);
        expect(initialResult.exitCode).toBe(1);

        const initialRuns = runStore.listRunsForFlow(
          "flow-20260501-120000-wt0001"
        );

        expect(initialRuns).toHaveLength(1);
        const preservedWorktreePath = initialRuns[0]?.worktreePath;
        expect(preservedWorktreePath).not.toBeNull();
        expect(
          preservedWorktreePath !== null &&
            preservedWorktreePath !== undefined &&
            existsSync(preservedWorktreePath)
        ).toBe(true);
        expect(
          readFileSync(
            path.join(preservedWorktreePath ?? "", "marker.txt"),
            "utf-8"
          )
        ).toBe("from-step-1");

        // Conflicting --in-place on worktree Flow must fail fast.
        const badInPlaceFake = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { XDG_STATE_HOME: fixture.xdgStateHome },
          tty: { stdinIsTTY: false, stdoutIsTTY: false },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          },
          store: { kind: "borrowed", store: runStore },
        });

        const badInPlace = await executeFlow(
          [],
          { resume: true, inPlace: true, yes: true },
          badInPlaceFake.host
        );

        expect(badInPlace.exitCode).toBe(1);
        expect(badInPlaceFake.stderrLines.join("\n")).toContain(
          "Cannot pass --in-place"
        );

        // Resume the worktree Flow: reuses preserved worktree for #40 (marker.txt already exists),
        // cleans up #40's worktree on success, and executes #41 in a fresh worktree.
        const seenCommands: string[] = [];

        const host2 = createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { XDG_STATE_HOME: fixture.xdgStateHome },
          tty: { stdinIsTTY: false, stdoutIsTTY: false },
          clock: {
            now: nextWtNow,
          },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchOpenIssues: async () =>
              await Promise.resolve({
                ok: true,
                issues: [makeOpenIssue(40), makeOpenIssue(41)],
              }),
            fetchIssueContext: async ({ issueNumber }) =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(issueNumber),
              }),
          },
          shell: {
            runCommandProcess: async (command, options) => {
              seenCommands.push(command);

              return await defaultShellCommandProcessRunner(command, options);
            },
          },
          store: { kind: "borrowed", store: runStore },
        });

        const resumeResult = await executeFlow(
          [],
          { resume: true, yes: true },
          host2.host
        );

        expect(resumeResult.exitCode).toBe(0);
        // #40 ran only verify (reusing marker.txt from preserved worktree); #41 ran prepare + verify.
        expect(seenCommands).toEqual([
          "cat marker.txt && rm marker.txt",
          "printf 'from-step-1' > marker.txt",
          "cat marker.txt && rm marker.txt",
        ]);

        // Preserved worktree was cleaned up on resumed success.
        expect(
          preservedWorktreePath !== null &&
            preservedWorktreePath !== undefined &&
            existsSync(preservedWorktreePath)
        ).toBe(false);

        const finalRuns = runStore.listRunsForFlow(
          "flow-20260501-120000-wt0001"
        );

        expect(finalRuns.map((r) => `${r.issue.number}:${r.status}`)).toEqual([
          "40:failed",
          "40:succeeded",
          "41:succeeded",
        ]);
        expect(finalRuns[1]?.resumedFromRunId).toBe(finalRuns[0]?.id ?? null);
        expect(finalRuns[1]?.resumedFromStep).toBe("verify");
      } finally {
        runStore.close();
      }
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );
});
