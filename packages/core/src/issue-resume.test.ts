import { Database } from "bun:sqlite";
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

import type { AgyReadiness } from "./agy-readiness.ts";
import type { AgyTurnTransport } from "./agy-turn-transport.ts";
import { defaultShellCommandProcessRunner } from "./command-runner.ts";
import type { ShellCommandProcessRunner } from "./command-runner.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import { HOPPER_CONFIG_VERSION } from "./hopper-config-schema.ts";
import type { HopperConfig } from "./hopper-config-schema.ts";
import { executeIssue } from "./issue.ts";
import { createSecretRedactor } from "./redaction.ts";
import { reconstructResumeInitialState } from "./run-resume.ts";
import {
  createRunStore,
  RunStepDetailSchema,
  RunStoreError,
} from "./run-store.ts";
import type { RunStore } from "./run-store.ts";
import { createFakeAgyReadiness } from "./testing/fake-agy-readiness.ts";
import { createFakeAgyTurnTransport } from "./testing/fake-agy-transport.ts";
import { createFakeRunHost } from "./testing/fake-run-host.ts";
import { WORKTREE_INTEGRATION_TEST_TIMEOUT_MS } from "./testing/worktree-test-timeouts.ts";
import { resolveLegacyWorktreePath } from "./workspace.ts";

const TEST_REPO = { owner: "acme", repo: "widgets" } as const;

const TEST_AUTH: ResolvedGitHubAuth = {
  kind: "token",
  token: "ghp_test",
  source: "gh-token-env",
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

interface GitFixture {
  rootDir: string;
  bareOriginDir: string;
  cloneDir: string;
  xdgStateHome: string;
}

const createGitRepoFixture = (): GitFixture => {
  const rootDir = makeTempDir("hopper-resume-git-");
  const bareOriginDir = path.join(rootDir, "origin.git");
  const seedDir = path.join(rootDir, "seed");
  const cloneDir = path.join(rootDir, "repo");
  const xdgStateHome = path.join(rootDir, "xdg-state");

  mkdirSync(bareOriginDir, { recursive: true });
  mkdirSync(seedDir, { recursive: true });

  runGitSync(bareOriginDir, ["init", "--bare", "-b", "main"]);
  runGitSync(seedDir, ["init", "-b", "main"]);
  writeFileSync(path.join(seedDir, "README.md"), "# main\n");
  writeFileSync(path.join(seedDir, ".gitignore"), ".env.local\n");
  runGitSync(seedDir, ["add", "README.md", ".gitignore"]);
  runGitSync(seedDir, ["commit", "-m", "initial commit"]);
  runGitSync(seedDir, ["remote", "add", "origin", bareOriginDir]);
  runGitSync(seedDir, ["push", "-u", "origin", "main"]);
  runGitSync(bareOriginDir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  runGitSync(rootDir, ["clone", bareOriginDir, cloneDir]);

  return { rootDir, bareOriginDir, cloneDir, xdgStateHome };
};

const writeHopperConfig = (projectRoot: string, config: HopperConfig): void => {
  writeFileSync(
    path.join(projectRoot, "hopper.json"),
    JSON.stringify(config, null, 2),
    "utf-8"
  );
};

const makeIssueContext = (
  number = 42,
  overrides: Partial<GitHubIssueContext["issue"]> = {}
): GitHubIssueContext => ({
  issue: {
    number,
    url: `https://github.com/acme/widgets/issues/${number}`,
    title: `Issue #${number}`,
    state: "OPEN",
    issueType: "Feature",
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

const createReadyAgyReadiness = (
  models: readonly string[] = ["claude-sonnet-4", "claude-opus-4"]
): AgyReadiness =>
  createFakeAgyReadiness({
    discoverModels: {
      ok: true,
      models: models.map((slug) => ({ slug, label: slug })),
      slugs: new Set(models),
    },
  }).readiness;

const BASE_FLOW_CONFIG: HopperConfig["flow"] = {
  includeLabels: { mode: "match-all", labels: ["ready"] },
  excludeLabels: { mode: "any", labels: ["blocked"] },
  skipParentIssues: true,
  skipBlockedIssues: true,
  skipIssuesWithOpenPr: true,
  excludeIssueTypes: { mode: "any", types: ["Epic"] },
};

const createInPlaceConfig = (
  pipelines: HopperConfig["pipelines"],
  defaultPipeline = Object.keys(pipelines)[0] ?? "work"
): HopperConfig => ({
  version: HOPPER_CONFIG_VERSION,
  defaultPipeline,
  workspace: { mode: "in-place" },
  flow: BASE_FLOW_CONFIG,
  pipelines,
});

describe("hopper issue --resume — flag validation, Run selection, and config drift", () => {
  it("rejects --run without --resume, empty --run, and unavailable Run Store", async () => {
    const projectRoot = makeTempDir("hopper-resume-flags-");

    writeHopperConfig(
      projectRoot,
      createInPlaceConfig({
        ci: {
          conversation: "isolated",
          steps: [
            {
              name: "check",
              type: "command",
              command: "echo ok",
              timeoutSeconds: 30,
              addToContext: { mode: "none" },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
          ],
        },
      })
    );

    const noResume = createFakeRunHost({ cwd: projectRoot });
    const res1 = await executeIssue(["42"], { run: "run-1" }, noResume.host);
    expect(res1.exitCode).toBe(1);
    expect(noResume.stderrLines.join("\n")).toContain(
      "--run requires --resume"
    );

    const emptyRun = createFakeRunHost({ cwd: projectRoot });

    const res2 = await executeIssue(
      ["42"],
      { resume: true, run: "   " },
      emptyRun.host
    );

    expect(res2.exitCode).toBe(1);
    expect(emptyRun.stderrLines.join("\n")).toContain("non-empty Run ID");

    const unavailableStore = createFakeRunHost({
      cwd: projectRoot,
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
      },
      store: {
        kind: "owned",
        open: () => {
          throw new RunStoreError(
            "/tmp/runs.db",
            "corrupt-database",
            "corrupt db"
          );
        },
      },
    });

    const res3 = await executeIssue(
      ["42"],
      { resume: true },
      unavailableStore.host
    );

    expect(res3.exitCode).toBe(1);
    expect(unavailableStore.stderrLines.join("\n")).toContain(
      "Run Store is unavailable"
    );

    // Also fail fast if Run Store degrades on createRun during --resume
    const writeFailDbPath = path.join(projectRoot, "write-fail-runs.db");
    using backingStore = createRunStore({ dbPath: writeFailDbPath });

    const seedRun = backingStore.createRun({
      repo: "acme/widgets",
      projectRoot,
      pipelineName: "ci",
      conversation: "isolated",
      workspace: { mode: "in-place" },
      trigger: "issue",
      issue: {
        number: 42,
        title: "Write fail",
        url: "https://github.com/acme/widgets/issues/42",
        labels: ["ready"],
        issueType: "Feature",
        parentNumber: null,
      },
    });

    backingStore.completeRun(seedRun.id, {
      status: "failed",
      finishedAt: "2026-05-01T10:01:00.000Z",
      durationMs: 1000,
      failure: {
        kind: "command-step-stopped",
        stepName: "check",
        message: "failed",
      },
    });

    let commandRan = false;

    const writeFailHost = createFakeRunHost({
      cwd: projectRoot,
      store: {
        kind: "borrowed",
        store: {
          ...backingStore,
          createRun: () => {
            throw new RunStoreError(writeFailDbPath, "io-error", "read-only");
          },
        },
      },
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
        resolveAuth: async () => await Promise.resolve(TEST_AUTH),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext(42) }),
      },
      shell: {
        runCommandProcess: async () => {
          commandRan = true;

          return await Promise.resolve({
            status: "exited",
            exitCode: 0,
            stdout: "",
            stderr: "",
          });
        },
      },
    });

    const res4 = await executeIssue(
      ["42"],
      { resume: true, run: seedRun.id },
      writeFailHost.host
    );

    expect(res4.exitCode).toBe(1);
    expect(commandRan).toBe(false);
    expect(writeFailHost.stderrLines.join("\n")).toContain(
      "Run Store became unavailable"
    );
  });

  it("auto-selects latest failed/interrupted Run (skipping running), supports omitting <target> with --run, validates mismatches, and permits resuming orphaned running Runs via --run", async () => {
    const projectRoot = makeTempDir("hopper-resume-select-");
    const dbPath = path.join(projectRoot, "runs.db");

    writeHopperConfig(
      projectRoot,
      createInPlaceConfig(
        {
          defaultPipe: {
            conversation: "isolated",
            steps: [
              {
                name: "noop",
                type: "command",
                command: "echo noop",
                timeoutSeconds: 30,
                addToContext: { mode: "none" },
                onSuccess: { action: "continue" },
                onFail: { action: "stop", outcome: "fail" },
              },
            ],
          },
          work: {
            conversation: "isolated",
            steps: [
              {
                name: "step1",
                type: "command",
                command: "echo step1",
                timeoutSeconds: 30,
                addToContext: { mode: "basic" },
                onSuccess: { action: "continue" },
                onFail: { action: "stop", outcome: "fail" },
              },
              {
                name: "step2",
                type: "command",
                command: "echo step2-{{issue.number}}",
                timeoutSeconds: 30,
                addToContext: { mode: "basic" },
                onSuccess: { action: "continue" },
                onFail: { action: "stop", outcome: "fail" },
              },
            ],
          },
        },
        "defaultPipe"
      )
    );

    let idCounter = 0;

    using store = createRunStore({
      dbPath,
      generateRunId: () => {
        idCounter += 1;

        return `run-${idCounter}`;
      },
    });

    // Run 1: failed at step2 on non-default pipeline "work"
    const run1 = store.createRun({
      repo: "acme/widgets",
      projectRoot,
      pipelineName: "work",
      conversation: "isolated",
      workspace: { mode: "in-place" },
      trigger: "issue",
      startedAt: "2026-05-01T10:00:00.000Z",
      issue: {
        number: 42,
        title: "Issue #42",
        url: "https://github.com/acme/widgets/issues/42",
        labels: ["ready"],
        issueType: "Feature",
        parentNumber: null,
      },
    });

    store.upsertRunStep(run1.id, {
      sequence: 1,
      stepName: "step1",
      stepType: "command",
      visit: 1,
      status: "succeeded",
      startedAt: "2026-05-01T10:00:00.000Z",
      finishedAt: "2026-05-01T10:00:01.000Z",
      durationMs: 1000,
      detail: {
        stepType: "command",
        maxRetries: 0,
        attempts: [
          {
            attempt: 1,
            maxAttempts: 1,
            command: "echo step1",
            startedAt: "2026-05-01T10:00:00.000Z",
            finishedAt: "2026-05-01T10:00:01.000Z",
            durationMs: 1000,
            outcome: {
              status: "succeeded",
              exitCode: 0,
              stdout: { text: "step1\n", truncated: false, omittedChars: 0 },
              stderr: { text: "", truncated: false, omittedChars: 0 },
            },
            outcomeHandler: null,
          },
        ],
        transition: { action: "continue", branch: "onSuccess" },
      },
    });

    store.completeRun(run1.id, {
      status: "failed",
      finishedAt: "2026-05-01T10:00:02.000Z",
      durationMs: 2000,
      failure: {
        kind: "command-step-stopped",
        stepName: "step2",
        message: "step2 failed",
      },
    });

    // Run 2: newer orphaned "running" Run (must NOT be auto-selected by plain --resume)
    const run2 = store.createRun({
      repo: "acme/widgets",
      projectRoot,
      pipelineName: "work",
      conversation: "isolated",
      workspace: { mode: "in-place" },
      trigger: "issue",
      startedAt: "2026-05-01T11:00:00.000Z",
      issue: {
        number: 42,
        title: "Issue #42",
        url: "https://github.com/acme/widgets/issues/42",
        labels: ["ready"],
        issueType: "Feature",
        parentNumber: null,
      },
    });

    store.upsertRunStep(run2.id, {
      sequence: 1,
      stepName: "step1",
      stepType: "command",
      visit: 1,
      status: "running",
      startedAt: "2026-05-01T11:00:00.000Z",
      finishedAt: null,
      durationMs: null,
      detail: {
        stepType: "command",
        maxRetries: 0,
        attempts: [],
        transition: null,
      },
    });

    // Run 3: different repo (for cross-repo check)
    const otherRepoRun = store.createRun({
      repo: "other/repo",
      projectRoot,
      pipelineName: "work",
      conversation: "isolated",
      workspace: { mode: "in-place" },
      trigger: "issue",
      startedAt: "2026-05-01T12:00:00.000Z",
      issue: {
        number: 42,
        title: "Other repo issue",
        url: "https://github.com/other/repo/issues/42",
        labels: ["ready"],
        issueType: "Feature",
        parentNumber: null,
      },
    });

    const executedCommands: string[] = [];

    const makeHost = () =>
      createFakeRunHost({
        cwd: projectRoot,
        env: process.env,
        clock: { now: () => new Date("2026-05-02T00:00:00.000Z") },
        store: { kind: "borrowed", store },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchIssueContext: async ({ issueNumber }) =>
            await Promise.resolve({
              ok: true,
              context: makeIssueContext(issueNumber),
            }),
        },
        shell: {
          runCommandProcess: async (command, opts) => {
            executedCommands.push(command);

            return await defaultShellCommandProcessRunner(command, opts);
          },
        },
      });

    // 1. Conflicting --pipeline override is rejected
    const badPipeline = makeHost();

    const badPipelineRes = await executeIssue(
      ["42"],
      { resume: true, pipeline: "defaultPipe" },
      badPipeline.host
    );

    expect(badPipelineRes.exitCode).toBe(1);
    expect(badPipeline.stderrLines.join("\n")).toContain(
      "Cannot override --pipeline"
    );

    // 2. --keep-worktree on in-place Run is rejected
    const badKeep = makeHost();

    const badKeepRes = await executeIssue(
      ["42"],
      { resume: true, keepWorktree: true },
      badKeep.host
    );

    expect(badKeepRes.exitCode).toBe(1);
    expect(badKeep.stderrLines.join("\n")).toContain(
      "Cannot use --keep-worktree"
    );

    // 3. Mismatched <target> + --run is rejected
    const mismatch = makeHost();

    const mismatchRes = await executeIssue(
      ["99"],
      { resume: true, run: run1.id },
      mismatch.host
    );

    expect(mismatchRes.exitCode).toBe(1);
    expect(mismatch.stderrLines.join("\n")).toContain(
      "does not match target issue #99"
    );

    // 4. Cross-repo --run is rejected
    const crossRepo = makeHost();

    const crossRepoRes = await executeIssue(
      [],
      { resume: true, run: otherRepoRun.id },
      crossRepo.host
    );

    expect(crossRepoRes.exitCode).toBe(1);
    expect(crossRepo.stderrLines.join("\n")).toContain(
      "does not match this repository"
    );

    // 5. Plain --resume selects run1 (skipping running run2), uses "work" pipeline (ignoring defaultPipeline), runs only step2
    const plainResume = makeHost();

    const plainRes = await executeIssue(
      ["42"],
      { resume: true },
      plainResume.host
    );

    expect(plainResume.stderrLines).toEqual([]);
    expect(plainRes.exitCode).toBe(0);
    expect(executedCommands).toEqual(["echo step2-42"]);

    const [createdByPlain] = store.listRuns({ repo: "acme/widgets" });
    expect(createdByPlain?.resumedFromRunId).toBe(run1.id);
    expect(createdByPlain?.resumedFromStep).toBe("step2");
    expect(createdByPlain?.status).toBe("succeeded");

    // Original run1 remains immutable
    expect(store.getRun(run1.id)?.status).toBe("failed");

    // 6. Explicit --resume --run <runningRunId> with omitted <target> resumes orphaned running run2 from step1
    executedCommands.length = 0;
    const explicitRunning = makeHost();

    const explicitRes = await executeIssue(
      [],
      { resume: true, run: run2.id },
      explicitRunning.host
    );

    expect(explicitRes.exitCode).toBe(0);
    expect(executedCommands).toEqual(["echo step1", "echo step2-42"]);
  });

  it("validates Hopper Config drift: allows prompt/model edits and rejects removed pipeline, changed conversation mode, or missing resume step", async () => {
    const projectRoot = makeTempDir("hopper-resume-drift-");
    const dbPath = path.join(projectRoot, "runs.db");
    const promptPath = path.join(projectRoot, "prompts", "ship.md");
    mkdirSync(path.dirname(promptPath), { recursive: true });
    writeFileSync(promptPath, "Original ship prompt", "utf-8");

    const baseConfig = createInPlaceConfig({
      shipper: {
        conversation: "isolated",
        steps: [
          {
            name: "ship",
            type: "prompt",
            model: "claude-sonnet-4",
            permissions: "plan",
            timeoutSeconds: 60,
            prompt: { source: "file", path: "prompts/ship.md" },
            addToContext: { mode: "none" },
          },
        ],
      },
    });

    writeHopperConfig(projectRoot, baseConfig);

    using store = createRunStore({ dbPath });

    const failedRun = store.createRun({
      repo: "acme/widgets",
      projectRoot,
      pipelineName: "shipper",
      conversation: "isolated",
      workspace: { mode: "in-place" },
      trigger: "issue",
      issue: {
        number: 10,
        title: "Drift test",
        url: "https://github.com/acme/widgets/issues/10",
        labels: ["ready"],
        issueType: "Feature",
        parentNumber: null,
      },
    });

    store.completeRun(failedRun.id, {
      status: "failed",
      finishedAt: "2026-05-01T10:01:00.000Z",
      durationMs: 60_000,
      failure: {
        kind: "prompt-step-failed",
        stepName: "ship",
        message: "quota",
      },
    });

    const runWithCurrentConfig = async () => {
      const transport = createFakeAgyTurnTransport({
        promptTurn: async () =>
          await Promise.resolve({
            ok: true,
            conversationId: "conv-after-edit",
            response: "Shipped with updated model!",
            stderr: "",
            humanWaitMs: 0,
            activeExecutionMs: 10,
          }),
      });

      const fake = createFakeRunHost({
        cwd: projectRoot,
        store: { kind: "borrowed", store },
        agy: {
          readiness: createReadyAgyReadiness([
            "claude-sonnet-4",
            "claude-opus-4",
          ]),
          transport: transport.transport,
        },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchIssueContext: async () =>
            await Promise.resolve({ ok: true, context: makeIssueContext(10) }),
        },
      });

      const res = await executeIssue(
        ["10"],
        { resume: true, run: failedRun.id },
        fake.host
      );

      return { res, stderr: fake.stderrLines.join("\n"), transport };
    };

    // 1. Removed pipeline fails fast
    const shipperPipeline = baseConfig.pipelines.shipper;
    expect(shipperPipeline).toBeDefined();

    if (shipperPipeline === undefined) {
      throw new Error("Expected shipper pipeline to be defined");
    }

    writeHopperConfig(
      projectRoot,
      createInPlaceConfig({
        renamed: shipperPipeline,
      })
    );
    const removedPipe = await runWithCurrentConfig();
    expect(removedPipe.res.exitCode).toBe(1);
    expect(removedPipe.stderr).toContain('pipeline "shipper" no longer exists');

    // 2. Changed Conversation Mode fails fast
    writeHopperConfig(
      projectRoot,
      createInPlaceConfig({
        shipper: {
          conversation: "shared",
          steps: [
            {
              name: "ship",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "file", path: "prompts/ship.md" },
            },
          ],
        },
      })
    );
    const changedConv = await runWithCurrentConfig();
    expect(changedConv.res.exitCode).toBe(1);
    expect(changedConv.stderr).toContain("changed Conversation Mode");

    // 3. Removed resume step fails fast
    writeHopperConfig(
      projectRoot,
      createInPlaceConfig({
        shipper: {
          conversation: "isolated",
          steps: [
            {
              name: "deploy",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "file", path: "prompts/ship.md" },
              addToContext: { mode: "none" },
            },
          ],
        },
      })
    );
    const removedStep = await runWithCurrentConfig();
    expect(removedStep.res.exitCode).toBe(1);
    expect(removedStep.stderr).toContain('resume step "ship" no longer exists');

    // 4. Model + prompt file edits are allowed and take effect immediately
    writeFileSync(promptPath, "Updated ship prompt on disk", "utf-8");
    writeHopperConfig(
      projectRoot,
      createInPlaceConfig({
        shipper: {
          conversation: "isolated",
          steps: [
            {
              name: "ship",
              type: "prompt",
              model: "claude-opus-4",
              permissions: "plan",
              timeoutSeconds: 120,
              prompt: { source: "file", path: "prompts/ship.md" },
              addToContext: { mode: "none" },
            },
          ],
        },
      })
    );
    const edited = await runWithCurrentConfig();
    expect(edited.res.exitCode).toBe(0);
    expect(edited.transport.promptCalls).toHaveLength(1);
    expect(edited.transport.promptCalls[0]?.model).toBe("claude-opus-4");
    expect(edited.transport.promptCalls[0]?.promptText).toContain(
      "Updated ship prompt on disk"
    );
  });

  it("resets onFail retry and jump budgets on resume and rejects succeeded Runs or post-Run worktree hygiene failures with --from-step hint", async () => {
    const projectRoot = makeTempDir("hopper-resume-budgets-");
    const dbPath = path.join(projectRoot, "runs.db");

    writeHopperConfig(
      projectRoot,
      createInPlaceConfig({
        retryPipe: {
          conversation: "isolated",
          steps: [
            {
              name: "flaky",
              type: "command",
              command: "check-cmd",
              timeoutSeconds: 30,
              addToContext: { mode: "none" },
              onSuccess: { action: "continue" },
              onFail: { action: "retry", maxRetries: 1 },
            },
          ],
        },
        jumpPipe: {
          conversation: "isolated",
          steps: [
            {
              name: "build",
              type: "command",
              command: "build-cmd",
              timeoutSeconds: 30,
              addToContext: { mode: "none" },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
            {
              name: "verify",
              type: "command",
              command: "verify-cmd",
              timeoutSeconds: 30,
              addToContext: { mode: "none" },
              onSuccess: { action: "continue" },
              onFail: { action: "jump", target: "build", maxJumps: 1 },
            },
          ],
        },
      })
    );

    using store = createRunStore({ dbPath });

    // 1. Run that exhausted retries on "flaky"
    const retryFailRun = store.createRun({
      repo: "acme/widgets",
      projectRoot,
      pipelineName: "retryPipe",
      conversation: "isolated",
      workspace: { mode: "in-place" },
      trigger: "issue",
      issue: {
        number: 20,
        title: "Retry budget",
        url: "https://github.com/acme/widgets/issues/20",
        labels: ["ready"],
        issueType: "Feature",
        parentNumber: null,
      },
    });

    store.completeRun(retryFailRun.id, {
      status: "failed",
      finishedAt: "2026-05-01T10:01:00.000Z",
      durationMs: 1000,
      failure: {
        kind: "retry-exhausted",
        stepName: "flaky",
        message: "exhausted",
      },
    });

    let flakyCalls = 0;

    const retryHost = createFakeRunHost({
      cwd: projectRoot,
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
        resolveAuth: async () => await Promise.resolve(TEST_AUTH),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext(20) }),
      },
      shell: {
        runCommandProcess: async () => {
          flakyCalls += 1;

          // Fail attempt 1, succeed attempt 2 (proving retry budget reset to maxRetries=1)
          return await Promise.resolve(
            flakyCalls === 1
              ? { status: "exited", exitCode: 1, stdout: "", stderr: "fail 1" }
              : { status: "exited", exitCode: 0, stdout: "ok", stderr: "" }
          );
        },
      },
    });

    const retryRes = await executeIssue(
      ["20"],
      { resume: true, run: retryFailRun.id },
      retryHost.host
    );

    expect(retryRes.exitCode).toBe(0);
    expect(flakyCalls).toBe(2);

    // 2. Run that hit jump-limit-exceeded on "verify" gets a fresh jump budget on resume
    const jumpFailRun = store.createRun({
      repo: "acme/widgets",
      projectRoot,
      pipelineName: "jumpPipe",
      conversation: "isolated",
      workspace: { mode: "in-place" },
      trigger: "issue",
      issue: {
        number: 21,
        title: "Jump budget",
        url: "https://github.com/acme/widgets/issues/21",
        labels: ["ready"],
        issueType: "Feature",
        parentNumber: null,
      },
    });

    store.completeRun(jumpFailRun.id, {
      status: "failed",
      finishedAt: "2026-05-01T10:01:00.000Z",
      durationMs: 1000,
      failure: {
        kind: "jump-limit-exceeded",
        stepName: "verify",
        message: "jump limit",
      },
    });

    let verifyCalls = 0;

    const jumpHost = createFakeRunHost({
      cwd: projectRoot,
      clock: { now: () => new Date("2026-05-02T00:00:00.000Z") },
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
        resolveAuth: async () => await Promise.resolve(TEST_AUTH),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext(21) }),
      },
      shell: {
        runCommandProcess: async (command) => {
          if (command.includes("verify-cmd")) {
            verifyCalls += 1;

            return await Promise.resolve(
              verifyCalls === 1
                ? { status: "exited", exitCode: 1, stdout: "", stderr: "jump!" }
                : { status: "exited", exitCode: 0, stdout: "pass", stderr: "" }
            );
          }

          return await Promise.resolve({
            status: "exited",
            exitCode: 0,
            stdout: "built",
            stderr: "",
          });
        },
      },
    });

    const jumpRes = await executeIssue(
      ["21"],
      { resume: true, run: jumpFailRun.id },
      jumpHost.host
    );

    expect(jumpHost.stderrLines).toEqual([]);
    expect(jumpRes.exitCode).toBe(0);
    expect(verifyCalls).toBe(2);

    // 3. Succeeded Run fails fast with --from-step hint
    const [succeededRun] = store.listRuns({
      issueNumber: 20,
      status: "succeeded",
    });

    expect(succeededRun?.status).toBe("succeeded");

    if (succeededRun === undefined) {
      throw new Error("Expected succeededRun to exist");
    }

    const succHost = createFakeRunHost({
      cwd: projectRoot,
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
      },
    });

    const succRes = await executeIssue(
      ["20"],
      { resume: true, run: succeededRun.id },
      succHost.host
    );

    expect(succRes.exitCode).toBe(1);
    expect(succHost.stderrLines.join("\n")).toContain("--from-step");
  });
});

describe("hopper issue --resume — worktree reuse, hygiene errors, and legacy v2 fallback", () => {
  it(
    "reuses preserved worktree without re-running copyFiles or setup, enforces missing-worktree fail-fast, and cleans up worktree + local ticket branch on clean resumed success",
    async () => {
      const fixture = createGitRepoFixture();
      const dbPath = path.join(fixture.rootDir, "runs.db");
      const setupLogPath = path.join(fixture.rootDir, "setup-count.log");
      writeFileSync(path.join(fixture.cloneDir, ".env.local"), "SECRET=1\n");

      const config: HopperConfig = {
        version: HOPPER_CONFIG_VERSION,
        defaultPipeline: "work",
        workspace: {
          mode: "worktree",
          baseBranch: { mode: "branch", name: "main" },
          copyFiles: [".env.local"],
          setup: {
            mode: "command",
            command: `echo ran >> ${JSON.stringify(setupLogPath)}`,
            timeoutSeconds: 30,
          },
          cleanup: "on-success",
          requireCleanExit: true,
        },
        flow: BASE_FLOW_CONFIG,
        pipelines: {
          work: {
            conversation: "isolated",
            steps: [
              {
                name: "prepare",
                type: "command",
                command: "git checkout -b feat/ticket-42 && echo hi > note.txt",
                timeoutSeconds: 30,
                addToContext: { mode: "basic" },
                onSuccess: { action: "continue" },
                onFail: { action: "stop", outcome: "fail" },
              },
              {
                name: "ship",
                type: "command",
                command:
                  "test -f note.txt && (git add note.txt && (git diff --cached --quiet || git commit -m 'add note')) && git push -u origin feat/ticket-42",
                timeoutSeconds: 30,
                addToContext: { mode: "none" },
                onSuccess: { action: "continue" },
                onFail: { action: "stop", outcome: "fail" },
              },
            ],
          },
        },
      };

      writeHopperConfig(fixture.cloneDir, config);

      using store = createRunStore({ dbPath });

      // First Run: "prepare" succeeds (creates branch & uncommitted note.txt), "ship" fails!
      let failShip = true;

      const makeHost = () =>
        createFakeRunHost({
          cwd: fixture.cloneDir,
          env: {
            ...process.env,
            XDG_STATE_HOME: fixture.xdgStateHome,
            GIT_AUTHOR_NAME: "Hopper Test",
            GIT_AUTHOR_EMAIL: "hopper-test@example.com",
            GIT_COMMITTER_NAME: "Hopper Test",
            GIT_COMMITTER_EMAIL: "hopper-test@example.com",
          },
          store: { kind: "borrowed", store },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(42),
              }),
          },
          shell: {
            runCommandProcess: async (command, opts) => {
              if (failShip && command.includes("git push")) {
                return await Promise.resolve({
                  status: "exited",
                  exitCode: 1,
                  stdout: "",
                  stderr: "simulated ship failure",
                });
              }

              return await defaultShellCommandProcessRunner(command, opts);
            },
          },
        });

      const firstHost = makeHost();
      const firstRes = await executeIssue(["42"], {}, firstHost.host);
      expect(firstRes.exitCode).toBe(1);

      const [firstRun] = store.listRuns({ repo: "acme/widgets" });
      expect(firstRun).toBeDefined();

      if (firstRun === undefined || firstRun.worktreePath === null) {
        throw new Error("Expected firstRun with worktreePath");
      }

      const firstWorktreePath = firstRun.worktreePath;
      expect(firstRun.failure?.kind).toBe("command-step-stopped");
      expect(firstRun.projectRoot).toBe(fixture.cloneDir);
      expect(firstRun.workspaceMode).toBe("worktree");
      expect(firstRun.baseBranch).toBe("main");
      expect(existsSync(firstWorktreePath)).toBe(true);
      expect(
        readFileSync(setupLogPath, "utf-8").trim().split("\n")
      ).toHaveLength(1);

      // Reject --in-place when resuming a worktree Run
      const inPlaceHost = makeHost();

      const inPlaceRes = await executeIssue(
        ["42"],
        { resume: true, inPlace: true },
        inPlaceHost.host
      );

      expect(inPlaceRes.exitCode).toBe(1);
      expect(inPlaceHost.stderrLines.join("\n")).toContain(
        "Cannot pass --in-place"
      );

      // Resume with --keep-worktree succeeds, reuses worktree without re-running setup, preserves worktree
      failShip = false;
      const keepHost = makeHost();

      const keepRes = await executeIssue(
        ["42"],
        { resume: true, run: firstRun.id, keepWorktree: true },
        keepHost.host
      );

      expect(keepRes.exitCode).toBe(0);
      expect(
        readFileSync(setupLogPath, "utf-8").trim().split("\n")
      ).toHaveLength(1);
      expect(existsSync(firstWorktreePath)).toBe(true);

      // Resume again without --keep-worktree (targeting firstRun) cleans up reused worktree + local ticket branch!
      const cleanHost = makeHost();

      const cleanRes = await executeIssue(
        ["42"],
        { resume: true, run: firstRun.id },
        cleanHost.host
      );

      expect(cleanRes.exitCode).toBe(0);
      expect(
        readFileSync(setupLogPath, "utf-8").trim().split("\n")
      ).toHaveLength(1);
      expect(existsSync(firstWorktreePath)).toBe(false);

      const remainingBranches = runGitSync(fixture.cloneDir, [
        "branch",
        "--list",
        "feat/ticket-42",
      ]);

      expect(remainingBranches).toBe("");

      // Now that the worktree is gone, resuming firstRun again fails fast (never recreates an empty worktree)
      const missingHost = makeHost();

      const missingRes = await executeIssue(
        ["42"],
        { resume: true, run: firstRun.id },
        missingHost.host
      );

      expect(missingRes.exitCode).toBe(1);
      expect(missingHost.stderrLines.join("\n")).toContain("no longer exists");

      // A worktree belonging to a different git repository fails fast too
      const otherFixture = createGitRepoFixture();
      const foreignWorktreePath = path.join(otherFixture.rootDir, "foreign-wt");
      runGitSync(otherFixture.cloneDir, [
        "worktree",
        "add",
        "--detach",
        foreignWorktreePath,
        "origin/main",
      ]);

      const foreignRun = store.createRun({
        repo: "acme/widgets",
        projectRoot: fixture.cloneDir,
        pipelineName: "work",
        conversation: "isolated",
        workspace: {
          mode: "worktree",
          attached: {
            worktreePath: foreignWorktreePath,
            baseBranch: "main",
          },
        },
        trigger: "issue",
        issue: {
          number: 43,
          title: "Foreign worktree",
          url: "https://github.com/acme/widgets/issues/43",
          labels: ["ready"],
          issueType: "Feature",
          parentNumber: null,
        },
      });

      store.upsertRunStep(foreignRun.id, {
        sequence: 1,
        stepName: "prepare",
        stepType: "command",
        visit: 1,
        status: "failed",
        startedAt: "2026-05-01T10:00:00.000Z",
        finishedAt: "2026-05-01T10:00:01.000Z",
        durationMs: 1000,
        detail: {
          stepType: "command",
          maxRetries: 0,
          attempts: [],
          transition: null,
        },
      });
      store.completeRun(foreignRun.id, {
        status: "failed",
        finishedAt: "2026-05-01T10:00:02.000Z",
        durationMs: 2000,
        failure: {
          kind: "command-step-stopped",
          stepName: "prepare",
          message: "failed",
        },
      });

      const foreignHost = makeHost();

      const foreignRes = await executeIssue(
        ["43"],
        { resume: true, run: foreignRun.id },
        foreignHost.host
      );

      expect(foreignRes.exitCode).toBe(1);
      expect(foreignHost.stderrLines.join("\n")).toContain(
        "does not belong to this repository"
      );
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "fails fast with actionable --from-step error naming final step and preserved worktree on post-Run worktree hygiene failure",
    async () => {
      const fixture = createGitRepoFixture();
      const dbPath = path.join(fixture.rootDir, "runs.db");

      const config: HopperConfig = {
        version: HOPPER_CONFIG_VERSION,
        defaultPipeline: "work",
        workspace: {
          mode: "worktree",
          baseBranch: { mode: "branch", name: "main" },
          copyFiles: [],
          setup: { mode: "none" },
          cleanup: "on-success",
          requireCleanExit: true,
        },
        flow: BASE_FLOW_CONFIG,
        pipelines: {
          work: {
            conversation: "isolated",
            steps: [
              {
                name: "ship",
                type: "command",
                command: "echo dirty > dirty.txt",
                timeoutSeconds: 30,
                addToContext: { mode: "none" },
                onSuccess: { action: "continue" },
                onFail: { action: "stop", outcome: "fail" },
              },
            ],
          },
        },
      };

      writeHopperConfig(fixture.cloneDir, config);
      using store = createRunStore({ dbPath });

      const makeHost = () =>
        createFakeRunHost({
          cwd: fixture.cloneDir,
          env: { ...process.env, XDG_STATE_HOME: fixture.xdgStateHome },
          store: { kind: "borrowed", store },
          github: {
            detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
            resolveAuth: async () => await Promise.resolve(TEST_AUTH),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(55),
              }),
          },
          shell: {
            runCommandProcess: defaultShellCommandProcessRunner,
          },
        });

      // Run 1: step "ship" succeeds, post-Run hygiene catches dirty worktree and fails with workspace-failed
      const first = makeHost();
      const firstRes = await executeIssue(["55"], {}, first.host);
      expect(firstRes.exitCode).toBe(1);
      expect(first.stdoutLines).toContain(
        "Replay final step with: hopper issue 55 --resume --from-step ship"
      );

      const [failedRun] = store.listRuns({ repo: "acme/widgets" });
      expect(failedRun?.failure?.kind).toBe("workspace-failed");
      expect(failedRun?.failure?.stepName).toBeNull();

      if (failedRun === undefined || failedRun.worktreePath === null) {
        throw new Error("Expected failedRun with worktreePath");
      }

      // Plain --resume fails fast naming "ship", preserved worktree path, and --from-step ship
      const resumeHost = makeHost();

      const resumeRes = await executeIssue(
        ["55"],
        { resume: true },
        resumeHost.host
      );

      expect(resumeRes.exitCode).toBe(1);
      const errText = resumeHost.stderrLines.join("\n");
      expect(errText).toContain("ship");
      expect(errText).toContain(failedRun.worktreePath);
      expect(errText).toContain("--from-step ship");
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "resumes at Step 1 and provisions a fresh worktree when a Run failed during initial worktree provisioning",
    async () => {
      const fixture = createGitRepoFixture();
      const dbPath = path.join(fixture.rootDir, "runs.db");

      const config: HopperConfig = {
        version: HOPPER_CONFIG_VERSION,
        defaultPipeline: "work",
        workspace: {
          mode: "worktree",
          baseBranch: { mode: "branch", name: "main" },
          copyFiles: [],
          setup: { mode: "none" },
          cleanup: "on-success",
          requireCleanExit: true,
        },
        flow: BASE_FLOW_CONFIG,
        pipelines: {
          work: {
            conversation: "isolated",
            steps: [
              {
                name: "step1",
                type: "command",
                command: "echo step1-ok",
                timeoutSeconds: 30,
                addToContext: { mode: "none" },
                onSuccess: { action: "continue" },
                onFail: { action: "stop", outcome: "fail" },
              },
            ],
          },
        },
      };

      writeHopperConfig(fixture.cloneDir, config);
      using store = createRunStore({ dbPath });

      // Simulate a Run that failed during worktree provisioning before Step 1 started
      const failedProvRun = store.createRun({
        repo: "acme/widgets",
        projectRoot: fixture.cloneDir,
        pipelineName: "work",
        conversation: "isolated",
        workspace: { mode: "worktree" },
        trigger: "issue",
        startedAt: "2026-05-01T10:00:00.000Z",
        issue: {
          number: 77,
          title: "Provision failed",
          url: "https://github.com/acme/widgets/issues/77",
          labels: ["ready"],
          issueType: "Feature",
          parentNumber: null,
        },
      });

      store.completeRun(failedProvRun.id, {
        status: "failed",
        finishedAt: "2026-05-01T10:00:05.000Z",
        durationMs: 5000,
        failure: {
          kind: "workspace-failed",
          stepName: null,
          message: "setup failed",
        },
      });

      const host = createFakeRunHost({
        cwd: fixture.cloneDir,
        env: { ...process.env, XDG_STATE_HOME: fixture.xdgStateHome },
        clock: { now: () => new Date("2026-05-02T00:00:00.000Z") },
        store: { kind: "borrowed", store },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchIssueContext: async () =>
            await Promise.resolve({ ok: true, context: makeIssueContext(77) }),
        },
        shell: {
          runCommandProcess: defaultShellCommandProcessRunner,
        },
      });

      const res = await executeIssue(["77"], { resume: true }, host.host);
      expect(res.exitCode).toBe(0);

      const [resumed] = store.listRuns({ repo: "acme/widgets" });
      expect(resumed?.resumedFromRunId).toBe(failedProvRun.id);
      expect(resumed?.resumedFromStep).toBe("step1");
      expect(resumed?.workspaceMode).toBe("worktree");
      expect(resumed?.worktreePath).not.toBeNull();
      expect(resumed?.status).toBe("succeeded");
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it(
    "migrates a legacy v2 SQLite Run Store and falls back to the deterministic legacy worktree path",
    async () => {
      const fixture = createGitRepoFixture();
      const dbPath = path.join(fixture.xdgStateHome, "hopper", "runs.db");
      mkdirSync(path.dirname(dbPath), { recursive: true });

      const legacyRunId = "20260501-120000-v2beef";

      const legacyWorktreePath = resolveLegacyWorktreePath({
        owner: TEST_REPO.owner,
        repo: TEST_REPO.repo,
        issueNumber: 88,
        runId: legacyRunId,
        env: { XDG_STATE_HOME: fixture.xdgStateHome },
      });

      mkdirSync(path.dirname(legacyWorktreePath), { recursive: true });
      runGitSync(fixture.cloneDir, [
        "worktree",
        "add",
        "--detach",
        legacyWorktreePath,
        "origin/main",
      ]);
      writeFileSync(
        path.join(legacyWorktreePath, "legacy-marker.txt"),
        "kept\n"
      );

      // Seed a real schema v2 database lacking the 5 v3 columns
      const v2Db = new Database(dbPath, { create: true, readwrite: true });

      try {
        v2Db.run(`
        CREATE TABLE runs (
          id TEXT PRIMARY KEY,
          repo_key TEXT NOT NULL,
          repo TEXT NOT NULL,
          project_root TEXT NOT NULL,
          pipeline_name TEXT NOT NULL,
          conversation TEXT NOT NULL CHECK (conversation IN ('isolated', 'shared')),
          shared_conversation_id TEXT,
          trigger TEXT NOT NULL CHECK (trigger IN ('issue', 'flow')),
          flow_id TEXT,
          issue_number INTEGER NOT NULL,
          issue_title TEXT NOT NULL,
          issue_url TEXT NOT NULL,
          issue_labels_json TEXT NOT NULL,
          issue_type TEXT,
          issue_parent_number INTEGER,
          status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'interrupted')),
          started_at TEXT NOT NULL,
          finished_at TEXT,
          duration_ms INTEGER,
          human_wait_ms INTEGER NOT NULL DEFAULT 0 CHECK (human_wait_ms >= 0),
          failure_json TEXT
        )
      `);
        v2Db.run(`
        CREATE TABLE run_steps (
          run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          sequence INTEGER NOT NULL,
          step_name TEXT NOT NULL,
          step_type TEXT NOT NULL CHECK (step_type IN ('prompt', 'command')),
          visit_number INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'interrupted')),
          started_at TEXT NOT NULL,
          finished_at TEXT,
          duration_ms INTEGER,
          detail_json TEXT NOT NULL,
          PRIMARY KEY (run_id, sequence)
        )
      `);
        v2Db.run(
          `
        INSERT INTO runs (
          id, repo_key, repo, project_root, pipeline_name, conversation,
          shared_conversation_id, trigger, flow_id, issue_number, issue_title,
          issue_url, issue_labels_json, issue_type, issue_parent_number,
          status, started_at, finished_at, duration_ms, human_wait_ms, failure_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
          [
            legacyRunId,
            "acme/widgets",
            "acme/widgets",
            fixture.cloneDir,
            "work",
            "isolated",
            null,
            "issue",
            null,
            88,
            "Legacy v2 issue",
            "https://github.com/acme/widgets/issues/88",
            '["ready"]',
            "Feature",
            null,
            "failed",
            "2026-05-01T12:00:00.000Z",
            "2026-05-01T12:01:00.000Z",
            60_000,
            0,
            JSON.stringify({
              kind: "command-step-stopped",
              stepName: "finish",
              message: "failed",
            }),
          ]
        );
        v2Db.run("PRAGMA user_version = 2");
      } finally {
        v2Db.close();
      }

      writeHopperConfig(fixture.cloneDir, {
        version: HOPPER_CONFIG_VERSION,
        defaultPipeline: "work",
        workspace: {
          mode: "worktree",
          baseBranch: { mode: "branch", name: "main" },
          copyFiles: [],
          setup: { mode: "none" },
          cleanup: "on-success",
          requireCleanExit: true,
        },
        flow: BASE_FLOW_CONFIG,
        pipelines: {
          work: {
            conversation: "isolated",
            steps: [
              {
                name: "finish",
                type: "command",
                command: "test -f legacy-marker.txt && rm legacy-marker.txt",
                timeoutSeconds: 30,
                addToContext: { mode: "none" },
                onSuccess: { action: "continue" },
                onFail: { action: "stop", outcome: "fail" },
              },
            ],
          },
        },
      });

      const host = createFakeRunHost({
        cwd: fixture.cloneDir,
        env: { ...process.env, XDG_STATE_HOME: fixture.xdgStateHome },
        store: {
          kind: "owned",
          open: (opts) => createRunStore(opts),
        },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchIssueContext: async () =>
            await Promise.resolve({ ok: true, context: makeIssueContext(88) }),
        },
        shell: {
          runCommandProcess: defaultShellCommandProcessRunner,
        },
      });

      const res = await executeIssue(["88"], { resume: true }, host.host);
      expect(res.exitCode).toBe(0);
      // Legacy worktree was reused (marker file found & removed) and cleaned up on clean success!
      expect(existsSync(legacyWorktreePath)).toBe(false);
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );
});

describe("hopper issue --resume — chained lineage state reconstruction (isolated & shared)", () => {
  it("reconstructs isolated Run Context (prompt summaries, resolved Agent Questions, command outcomes) across 3 chained Runs and re-fetches fresh GitHub issue context", async () => {
    const projectRoot = makeTempDir("hopper-resume-isolated-chain-");
    const dbPath = path.join(projectRoot, "runs.db");

    writeHopperConfig(
      projectRoot,
      createInPlaceConfig({
        iso: {
          conversation: "isolated",
          steps: [
            {
              name: "plan",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Plan #{{issue.number}}" },
              addToContext: {
                mode: "summarize",
                model: "claude-sonnet-4",
                timeoutSeconds: 30,
              },
            },
            {
              name: "check",
              type: "command",
              command: "echo check-output",
              timeoutSeconds: 30,
              addToContext: { mode: "full", maxOutputChars: 1000 },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
            {
              name: "ship",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Ship #{{issue.number}}" },
              addToContext: { mode: "none" },
            },
          ],
        },
      })
    );

    using store = createRunStore({ dbPath });

    // Run 1: "plan" succeeds with an Agent Question + summary, "check" fails
    let issueFetchCount = 0;

    const run1Transport = createFakeAgyTurnTransport({
      promptTurn: async (opts) => {
        await opts.onAgentQuestion?.({
          round: 1,
          message: "Need clarification",
          precedingContext: "Need clarification",
          signal: new AbortController().signal,
          questions: [
            {
              index: 0,
              prompt: "Pick database?",
              selectionMode: "single",
              options: [{ value: "sqlite", title: "SQLite" }],
              allowOther: false,
            },
          ],
        });

        return {
          ok: true,
          conversationId: "conv-plan",
          response: "Planned with SQLite",
          stderr: "",
          humanWaitMs: 10,
          activeExecutionMs: 20,
        };
      },
      summarizeTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-plan",
          summary: "Plan summary: use SQLite",
          stderr: "",
          durationSeconds: 1,
          numTurns: 1,
        }),
    });

    const host1 = createFakeRunHost({
      cwd: projectRoot,
      clock: { now: () => new Date("2026-05-01T10:00:00.000Z") },
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        isCI: false,
        promptAgentQuestions: async () =>
          await Promise.resolve({
            status: "completed",
            scrollbackLines: [],
            answers: [
              {
                questionIndex: 0,
                status: "answered",
                selectedValues: ["sqlite"],
                otherText: null,
              },
            ],
          }),
      },
      store: { kind: "borrowed", store },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: run1Transport.transport,
      },
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
        resolveAuth: async () => await Promise.resolve(TEST_AUTH),
        fetchIssueContext: async () => {
          issueFetchCount += 1;

          return await Promise.resolve({
            ok: true,
            context: makeIssueContext(42, {
              title: `Title v${issueFetchCount}`,
            }),
          });
        },
      },
      shell: {
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 1,
            stdout: "",
            stderr: "check failed",
          }),
      },
    });

    const run1Res = await executeIssue(["42"], {}, host1.host);
    expect(run1Res.exitCode).toBe(1);

    // Run 2: resumes at "check" (succeeds), fails at "ship"
    const run2Transport = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: false,
          kind: "agy-error",
          message: "quota exceeded",
          exitCode: 1,
          status: null,
          finishedReason: null,
          agyError: null,
          deniedActions: [],
          stdout: "",
          stderr: "",
          excerpt: null,
          humanWaitMs: 0,
          activeExecutionMs: 5,
        }),
    });

    const host2 = createFakeRunHost({
      cwd: projectRoot,
      clock: { now: () => new Date("2026-05-01T11:00:00.000Z") },
      store: { kind: "borrowed", store },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: run2Transport.transport,
      },
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
        resolveAuth: async () => await Promise.resolve(TEST_AUTH),
        fetchIssueContext: async () => {
          issueFetchCount += 1;

          return await Promise.resolve({
            ok: true,
            context: makeIssueContext(42, {
              title: `Title v${issueFetchCount}`,
            }),
          });
        },
      },
      shell: {
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 0,
            stdout: "all checks green\n",
            stderr: "",
          }),
      },
    });

    const run2Res = await executeIssue(["42"], { resume: true }, host2.host);
    expect(run2Res.exitCode).toBe(1);

    // Run 3: resumes at "ship" and succeeds; must receive fresh GitHub title + plan summary + Agent Question + check output!
    const run3Transport = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-ship",
          response: "Shipped!",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 15,
        }),
    });

    const host3 = createFakeRunHost({
      cwd: projectRoot,
      clock: { now: () => new Date("2026-05-01T12:00:00.000Z") },
      store: { kind: "borrowed", store },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: run3Transport.transport,
      },
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
        resolveAuth: async () => await Promise.resolve(TEST_AUTH),
        fetchIssueContext: async () => {
          issueFetchCount += 1;

          return await Promise.resolve({
            ok: true,
            context: makeIssueContext(42, {
              title: `Title v${issueFetchCount}`,
            }),
          });
        },
      },
    });

    const run3Res = await executeIssue(["42"], { resume: true }, host3.host);
    expect(run3Res.exitCode).toBe(0);

    expect(issueFetchCount).toBe(3);
    const shipPrompt = run3Transport.promptCalls[0]?.promptText ?? "";
    expect(shipPrompt).toContain("Title v3");
    expect(shipPrompt).toContain("Plan summary: use SQLite");
    expect(shipPrompt).toContain('prompt="Pick database?"');
    expect(shipPrompt).toContain("SQLite");
    expect(shipPrompt).toContain("all checks green");

    const allRuns = store.listRuns({ repo: "acme/widgets" });
    expect(allRuns).toHaveLength(3);
    const [latestRun] = allRuns;
    expect(latestRun).toBeDefined();

    if (latestRun !== undefined) {
      expect(store.getRunLineage(latestRun.id)).toHaveLength(3);
    }
  });

  it("resumes sharedConversationId via session/resume and delivers only unseen command Run Context entries incrementally", async () => {
    const projectRoot = makeTempDir("hopper-resume-shared-");
    const dbPath = path.join(projectRoot, "runs.db");

    writeHopperConfig(
      projectRoot,
      createInPlaceConfig({
        sharedPipe: {
          conversation: "shared",
          steps: [
            {
              name: "implement",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Implement #{{issue.number}}" },
            },
            {
              name: "lint",
              type: "command",
              command: "echo lint-ok",
              timeoutSeconds: 30,
              addToContext: { mode: "full", maxOutputChars: 1000 },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
            {
              name: "review",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Review #{{issue.number}}" },
            },
            {
              name: "test",
              type: "command",
              command: "echo test-ok",
              timeoutSeconds: 30,
              addToContext: { mode: "full", maxOutputChars: 1000 },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
            {
              name: "ship",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Ship #{{issue.number}}" },
            },
          ],
        },
      })
    );

    using store = createRunStore({ dbPath });

    // Run 1: implement (conv-shared-1) -> lint -> review (sees lint) -> test -> ship FAILS
    let sharedTurn = 0;

    const run1Transport = createFakeAgyTurnTransport({
      promptTurn: async () => {
        sharedTurn += 1;

        if (sharedTurn === 1) {
          return await Promise.resolve({
            ok: true,
            conversationId: "conv-shared-1",
            response: "Implemented",
            stderr: "",
            humanWaitMs: 0,
            activeExecutionMs: 10,
          });
        }

        if (sharedTurn === 2) {
          return await Promise.resolve({
            ok: true,
            conversationId: "conv-shared-1",
            response: "Reviewed",
            stderr: "",
            humanWaitMs: 0,
            activeExecutionMs: 10,
          });
        }

        return await Promise.resolve({
          ok: false,
          kind: "agy-error",
          message: "quota",
          exitCode: 1,
          status: null,
          finishedReason: null,
          agyError: null,
          deniedActions: [],
          stdout: "",
          stderr: "",
          excerpt: null,
          humanWaitMs: 0,
          activeExecutionMs: 5,
        });
      },
    });

    const host1 = createFakeRunHost({
      cwd: projectRoot,
      clock: { now: () => new Date("2026-05-01T10:00:00.000Z") },
      store: { kind: "borrowed", store },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: run1Transport.transport,
      },
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
        resolveAuth: async () => await Promise.resolve(TEST_AUTH),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext(60) }),
      },
      shell: {
        runCommandProcess: defaultShellCommandProcessRunner,
      },
    });

    const sharedRun1Res = await executeIssue(["60"], {}, host1.host);
    expect(sharedRun1Res.exitCode).toBe(1);

    // Run 2: resumes at "ship" -> must pass conversationId="conv-shared-1", omit Issue Preamble,
    // deliver ONLY "test" (not "lint", which was already seen by "review")!
    const run2Transport = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-shared-1",
          response: "Shipped cleanly!",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 10,
        }),
    });

    const host2 = createFakeRunHost({
      cwd: projectRoot,
      clock: { now: () => new Date("2026-05-01T11:00:00.000Z") },
      store: { kind: "borrowed", store },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: run2Transport.transport,
      },
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
        resolveAuth: async () => await Promise.resolve(TEST_AUTH),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext(60) }),
      },
    });

    const sharedRun2Res = await executeIssue(
      ["60"],
      { resume: true },
      host2.host
    );

    expect(sharedRun2Res.exitCode).toBe(0);

    expect(run2Transport.promptCalls).toHaveLength(1);
    const [shipCall] = run2Transport.promptCalls;
    expect(shipCall?.conversationId).toBe("conv-shared-1");
    expect(shipCall?.promptText).not.toContain("<hopper-issue");
    expect(shipCall?.promptText).toContain("test-ok");
    expect(shipCall?.promptText).not.toContain("lint-ok");
  });

  it("starts a fresh shared conversation with Issue Preamble when resuming from Step 1", async () => {
    const projectRoot = makeTempDir("hopper-resume-shared-step1-");
    const dbPath = path.join(projectRoot, "runs.db");

    writeHopperConfig(
      projectRoot,
      createInPlaceConfig({
        sharedPipe: {
          conversation: "shared",
          steps: [
            {
              name: "implement",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Implement #{{issue.number}}" },
            },
          ],
        },
      })
    );

    using store = createRunStore({ dbPath });

    const failedStep1 = store.createRun({
      repo: "acme/widgets",
      projectRoot,
      pipelineName: "sharedPipe",
      conversation: "shared",
      workspace: { mode: "in-place" },
      trigger: "issue",
      issue: {
        number: 61,
        title: "Shared Step 1",
        url: "https://github.com/acme/widgets/issues/61",
        labels: ["ready"],
        issueType: "Feature",
        parentNumber: null,
      },
    });

    store.setSharedConversationId(failedStep1.id, "conv-stale");
    store.completeRun(failedStep1.id, {
      status: "failed",
      finishedAt: "2026-05-01T10:01:00.000Z",
      durationMs: 1000,
      failure: {
        kind: "prompt-step-failed",
        stepName: "implement",
        message: "failed",
      },
    });

    const transport = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-fresh-1",
          response: "Fresh start!",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 10,
        }),
    });

    const host = createFakeRunHost({
      cwd: projectRoot,
      store: { kind: "borrowed", store },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: transport.transport,
      },
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
        resolveAuth: async () => await Promise.resolve(TEST_AUTH),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext(61) }),
      },
    });

    const step1Res = await executeIssue(["61"], { resume: true }, host.host);
    expect(step1Res.exitCode).toBe(0);
    expect(transport.promptCalls).toHaveLength(1);
    expect(transport.promptCalls[0]?.conversationId).toBeUndefined();
    expect(transport.promptCalls[0]?.promptText).toContain("<hopper-issue");
  });
});

describe("hopper issue --resume --from-step — flag validation, selection, and replay", () => {
  it("rejects --from-step without --resume, empty --from-step, and unknown step names", async () => {
    const projectRoot = makeTempDir("hopper-from-step-flags-");
    const dbPath = path.join(projectRoot, "runs.db");

    writeHopperConfig(
      projectRoot,
      createInPlaceConfig({
        ci: {
          conversation: "isolated",
          steps: [
            {
              name: "build",
              type: "command",
              command: "echo build",
              timeoutSeconds: 30,
              addToContext: { mode: "none" },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
            {
              name: "test",
              type: "command",
              command: "echo test",
              timeoutSeconds: 30,
              addToContext: { mode: "none" },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
          ],
        },
      })
    );

    // 1. --from-step without --resume
    const noResume = createFakeRunHost({ cwd: projectRoot });

    const res1 = await executeIssue(
      ["42"],
      { fromStep: "test" },
      noResume.host
    );

    expect(res1.exitCode).toBe(1);
    expect(noResume.stderrLines.join("\n")).toContain(
      "--from-step requires --resume"
    );

    // 2. Empty --from-step
    const emptyStep = createFakeRunHost({ cwd: projectRoot });

    const res2 = await executeIssue(
      ["42"],
      { resume: true, fromStep: "   " },
      emptyStep.host
    );

    expect(res2.exitCode).toBe(1);
    expect(emptyStep.stderrLines.join("\n")).toContain("non-empty Step name");

    // 3. Step does not exist in resumed Run's current Pipeline
    using store = createRunStore({ dbPath });

    const succeededRun = store.createRun({
      repo: "acme/widgets",
      projectRoot,
      pipelineName: "ci",
      conversation: "isolated",
      workspace: { mode: "in-place" },
      trigger: "issue",
      issue: {
        number: 42,
        title: "Test #42",
        url: "https://github.com/acme/widgets/issues/42",
        labels: ["ready"],
        issueType: "Feature",
        parentNumber: null,
      },
    });

    store.completeRun(succeededRun.id, {
      status: "succeeded",
      finishedAt: "2026-05-01T10:01:00.000Z",
      durationMs: 1000,
    });

    const missingStepHost = createFakeRunHost({
      cwd: projectRoot,
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
      },
    });

    const res3 = await executeIssue(
      ["42"],
      { resume: true, fromStep: "nonexistent" },
      missingStepHost.host
    );

    expect(res3.exitCode).toBe(1);
    expect(missingStepHost.stderrLines.join("\n")).toContain("nonexistent");
    expect(missingStepHost.stderrLines.join("\n")).toContain("does not exist");
  });

  it("auto-selects the latest completed Run (including succeeded, still excluding running) and replays an in-place succeeded Run", async () => {
    const projectRoot = makeTempDir("hopper-from-step-select-");
    const dbPath = path.join(projectRoot, "runs.db");

    writeHopperConfig(
      projectRoot,
      createInPlaceConfig({
        ci: {
          conversation: "isolated",
          steps: [
            {
              name: "step1",
              type: "command",
              command: "echo s1",
              timeoutSeconds: 30,
              addToContext: { mode: "basic" },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
            {
              name: "step2",
              type: "command",
              command: "echo s2",
              timeoutSeconds: 30,
              addToContext: { mode: "basic" },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
          ],
        },
      })
    );

    let tick = 0;

    const nextNow = () => {
      tick += 1;

      return new Date(Date.parse("2026-05-01T10:00:00.000Z") + tick * 1000);
    };

    using store = createRunStore({ dbPath, now: nextNow });

    // Older failed Run
    const failedRun = store.createRun({
      repo: "acme/widgets",
      projectRoot,
      pipelineName: "ci",
      conversation: "isolated",
      workspace: { mode: "in-place" },
      trigger: "issue",
      issue: {
        number: 70,
        title: "Issue #70",
        url: "https://github.com/acme/widgets/issues/70",
        labels: ["ready"],
        issueType: "Feature",
        parentNumber: null,
      },
    });

    store.completeRun(failedRun.id, {
      status: "failed",
      finishedAt: "2026-05-01T10:01:00.000Z",
      durationMs: 1000,
      failure: {
        kind: "command-step-stopped",
        stepName: "step1",
        message: "failed",
      },
    });

    // Newer succeeded Run
    const succeededRun = store.createRun({
      repo: "acme/widgets",
      projectRoot,
      pipelineName: "ci",
      conversation: "isolated",
      workspace: { mode: "in-place" },
      trigger: "issue",
      issue: {
        number: 70,
        title: "Issue #70",
        url: "https://github.com/acme/widgets/issues/70",
        labels: ["ready"],
        issueType: "Feature",
        parentNumber: null,
      },
    });

    store.completeRun(succeededRun.id, {
      status: "succeeded",
      finishedAt: "2026-05-01T10:02:00.000Z",
      durationMs: 1000,
    });

    // Even newer running Run (must still be excluded from auto-selection!)
    store.createRun({
      repo: "acme/widgets",
      projectRoot,
      pipelineName: "ci",
      conversation: "isolated",
      workspace: { mode: "in-place" },
      trigger: "issue",
      issue: {
        number: 70,
        title: "Issue #70",
        url: "https://github.com/acme/widgets/issues/70",
        labels: ["ready"],
        issueType: "Feature",
        parentNumber: null,
      },
    });

    const executedCommands: string[] = [];

    const host = createFakeRunHost({
      cwd: projectRoot,
      store: { kind: "borrowed", store },
      clock: { now: nextNow },
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
        resolveAuth: async () => await Promise.resolve(TEST_AUTH),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext(70) }),
      },
      shell: {
        runCommandProcess: async (command) => {
          executedCommands.push(command);

          return await Promise.resolve({
            status: "exited",
            exitCode: 0,
            stdout: "ok",
            stderr: "",
          });
        },
      },
    });

    const res = await executeIssue(
      ["70"],
      { resume: true, fromStep: "step2" },
      host.host
    );

    expect(res.exitCode).toBe(0);
    expect(executedCommands).toEqual(["echo s2"]);

    const allRuns = store.listRuns({ repo: "acme/widgets", issueNumber: 70 });

    const replayed = allRuns.find(
      (run) => run.resumedFromRunId === succeededRun.id
    );

    expect(replayed).toBeDefined();
    expect(replayed?.resumedFromStep).toBe("step2");
    expect(replayed?.status).toBe("succeeded");
  });

  it(
    "replays post-Run worktree hygiene failure (workspace-failed, stepName: null) and fails fast when a succeeded worktree Run was already cleaned up",
    async () => {
      const git = createGitRepoFixture();
      const dbPath = path.join(git.rootDir, "runs.db");

      writeHopperConfig(git.cloneDir, {
        version: HOPPER_CONFIG_VERSION,
        defaultPipeline: "ship-pipe",
        workspace: {
          mode: "worktree",
          baseBranch: { mode: "branch", name: "main" },
          cleanup: "on-success",
          requireCleanExit: true,
          copyFiles: [],
          setup: { mode: "none" },
        },
        flow: BASE_FLOW_CONFIG,
        pipelines: {
          "ship-pipe": {
            conversation: "isolated",
            steps: [
              {
                name: "implement",
                type: "command",
                command:
                  "git checkout -b feat/ticket-71 && echo done > work.txt",
                timeoutSeconds: 30,
                addToContext: { mode: "none" },
                onSuccess: { action: "continue" },
                onFail: { action: "stop", outcome: "fail" },
              },
              {
                name: "ship",
                type: "command",
                command: "echo ship",
                timeoutSeconds: 30,
                addToContext: { mode: "none" },
                onSuccess: { action: "continue" },
                onFail: { action: "stop", outcome: "fail" },
              },
            ],
          },
        },
      });

      using store = createRunStore({ dbPath });
      const env = { ...process.env, XDG_STATE_HOME: git.xdgStateHome };

      // 1. Run fails post-Run worktree hygiene because work.txt is left uncommitted
      const host1 = createFakeRunHost({
        cwd: git.cloneDir,
        env,
        store: { kind: "borrowed", store },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchIssueContext: async () =>
            await Promise.resolve({ ok: true, context: makeIssueContext(71) }),
        },
        shell: {
          runCommandProcess: defaultShellCommandProcessRunner,
        },
      });

      const first = await executeIssue(["71"], {}, host1.host);
      expect(first.exitCode).toBe(1);

      const [firstRunHeader] = store.listRuns({
        repo: "acme/widgets",
        issueNumber: 71,
      });

      expect(firstRunHeader?.status).toBe("failed");
      expect(firstRunHeader?.failure?.kind).toBe("workspace-failed");
      expect(firstRunHeader?.failure?.stepName).toBeNull();
      const preservedWorktree = firstRunHeader?.worktreePath ?? "";
      expect(existsSync(preservedWorktree)).toBe(true);

      // Update ship step to commit & push work.txt so hygiene passes on replay
      writeHopperConfig(git.cloneDir, {
        version: HOPPER_CONFIG_VERSION,
        defaultPipeline: "ship-pipe",
        workspace: {
          mode: "worktree",
          baseBranch: { mode: "branch", name: "main" },
          cleanup: "on-success",
          requireCleanExit: true,
          copyFiles: [],
          setup: { mode: "none" },
        },
        flow: BASE_FLOW_CONFIG,
        pipelines: {
          "ship-pipe": {
            conversation: "isolated",
            steps: [
              {
                name: "implement",
                type: "command",
                command: "exit 1",
                timeoutSeconds: 30,
                addToContext: { mode: "none" },
                onSuccess: { action: "continue" },
                onFail: { action: "stop", outcome: "fail" },
              },
              {
                name: "ship",
                type: "command",
                command:
                  'git add work.txt && git -c user.name="Hopper" -c user.email="hopper@example.com" commit -m "ship" && git push -u origin HEAD',
                timeoutSeconds: 30,
                addToContext: { mode: "none" },
                onSuccess: { action: "continue" },
                onFail: { action: "stop", outcome: "fail" },
              },
            ],
          },
        },
      });

      // 2. Replay from "ship" with --keep-worktree — skips "implement" (which would exit 1), ships work.txt, preserves worktree
      const host2 = createFakeRunHost({
        cwd: git.cloneDir,
        env,
        store: { kind: "borrowed", store },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchIssueContext: async () =>
            await Promise.resolve({ ok: true, context: makeIssueContext(71) }),
        },
        shell: {
          runCommandProcess: defaultShellCommandProcessRunner,
        },
      });

      const replayKeepRes = await executeIssue(
        ["71"],
        { resume: true, fromStep: "ship", keepWorktree: true },
        host2.host
      );

      expect(replayKeepRes.exitCode).toBe(0);
      expect(existsSync(preservedWorktree)).toBe(true);

      // 3. Replay the succeeded --keep-worktree Run from "ship" without --keep-worktree — succeeds and cleans up worktree
      writeHopperConfig(git.cloneDir, {
        version: HOPPER_CONFIG_VERSION,
        defaultPipeline: "ship-pipe",
        workspace: {
          mode: "worktree",
          baseBranch: { mode: "branch", name: "main" },
          cleanup: "on-success",
          requireCleanExit: true,
          copyFiles: [],
          setup: { mode: "none" },
        },
        flow: BASE_FLOW_CONFIG,
        pipelines: {
          "ship-pipe": {
            conversation: "isolated",
            steps: [
              {
                name: "implement",
                type: "command",
                command: "exit 1",
                timeoutSeconds: 30,
                addToContext: { mode: "none" },
                onSuccess: { action: "continue" },
                onFail: { action: "stop", outcome: "fail" },
              },
              {
                name: "ship",
                type: "command",
                command: "test -f work.txt",
                timeoutSeconds: 30,
                addToContext: { mode: "none" },
                onSuccess: { action: "continue" },
                onFail: { action: "stop", outcome: "fail" },
              },
            ],
          },
        },
      });

      const host2b = createFakeRunHost({
        cwd: git.cloneDir,
        env,
        store: { kind: "borrowed", store },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchIssueContext: async () =>
            await Promise.resolve({ ok: true, context: makeIssueContext(71) }),
        },
        shell: {
          runCommandProcess: defaultShellCommandProcessRunner,
        },
      });

      const replayCleanRes = await executeIssue(
        ["71"],
        { resume: true, fromStep: "ship" },
        host2b.host
      );

      expect(replayCleanRes.exitCode).toBe(0);
      expect(existsSync(preservedWorktree)).toBe(false);

      // 4. Replaying the now-succeeded Run whose worktree was cleaned up must fail fast
      const host3 = createFakeRunHost({
        cwd: git.cloneDir,
        env,
        store: { kind: "borrowed", store },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchIssueContext: async () =>
            await Promise.resolve({ ok: true, context: makeIssueContext(71) }),
        },
        shell: {
          runCommandProcess: defaultShellCommandProcessRunner,
        },
      });

      const cleanedUpRes = await executeIssue(
        ["71"],
        { resume: true, fromStep: "ship" },
        host3.host
      );

      expect(cleanedUpRes.exitCode).toBe(1);
      expect(host3.stderrLines.join("\n")).toContain("no longer exists");
    },
    WORKTREE_INTEGRATION_TEST_TIMEOUT_MS
  );

  it("truncates isolated lineage strictly before --from-step cutoff (including across chained replays)", async () => {
    const projectRoot = makeTempDir("hopper-from-step-isolated-trunc-");
    const dbPath = path.join(projectRoot, "runs.db");

    writeHopperConfig(
      projectRoot,
      createInPlaceConfig({
        iso: {
          conversation: "isolated",
          steps: [
            {
              name: "plan",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Plan #{{issue.number}}" },
              addToContext: {
                mode: "summarize",
                model: "claude-sonnet-4",
                timeoutSeconds: 30,
              },
            },
            {
              name: "check",
              type: "command",
              command: "echo check-output",
              timeoutSeconds: 30,
              addToContext: { mode: "basic" },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
            {
              name: "implement",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Implement #{{issue.number}}" },
              addToContext: {
                mode: "summarize",
                model: "claude-sonnet-4",
                timeoutSeconds: 30,
              },
            },
            {
              name: "ship",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Ship #{{issue.number}}" },
              addToContext: {
                mode: "summarize",
                model: "claude-sonnet-4",
                timeoutSeconds: 30,
              },
            },
          ],
        },
      })
    );

    let tick = 0;

    const nextNow = () => {
      tick += 1;

      return new Date(Date.parse("2026-05-01T12:00:00.000Z") + tick * 1000);
    };

    using store = createRunStore({ dbPath, now: nextNow });

    // R1: run all 4 steps to completion
    let r1Conv = 0;

    const r1Summaries = [
      "PLAN-SUMMARY-R1",
      "IMPL-SUMMARY-R1",
      "SHIP-SUMMARY-R1",
    ];

    let r1SumIdx = 0;

    const r1Transport = createFakeAgyTurnTransport({
      promptTurn: async () => {
        r1Conv += 1;

        return await Promise.resolve({
          ok: true,
          conversationId: `conv-r1-${r1Conv}`,
          response: `response-r1-${r1Conv}`,
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 10,
        });
      },
      summarizeTurn: async (opts) => {
        const summary = r1Summaries[r1SumIdx] ?? "unexpected";
        r1SumIdx += 1;

        return await Promise.resolve({
          ok: true,
          conversationId: opts.conversationId,
          summary,
          stderr: "",
          durationSeconds: 1,
          numTurns: 1,
        });
      },
    });

    const makeHost = (
      transport: ReturnType<typeof createFakeAgyTurnTransport>
    ) =>
      createFakeRunHost({
        cwd: projectRoot,
        store: { kind: "borrowed", store },
        clock: { now: nextNow },
        agy: {
          readiness: createReadyAgyReadiness(),
          transport: transport.transport,
        },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchIssueContext: async () =>
            await Promise.resolve({ ok: true, context: makeIssueContext(72) }),
        },
        shell: {
          runCommandProcess: async () =>
            await Promise.resolve({
              status: "exited",
              exitCode: 0,
              stdout: "check-ok",
              stderr: "",
            }),
        },
      });

    const r1Res = await executeIssue(["72"], {}, makeHost(r1Transport).host);
    expect(r1Res.exitCode).toBe(0);

    // R2: replay from "implement" — must NOT see IMPL-SUMMARY-R1 or SHIP-SUMMARY-R1
    let r2Conv = 0;
    const r2Summaries = ["IMPL-SUMMARY-R2", "SHIP-SUMMARY-R2"];
    let r2SumIdx = 0;

    const r2Transport = createFakeAgyTurnTransport({
      promptTurn: async () => {
        r2Conv += 1;

        return await Promise.resolve({
          ok: true,
          conversationId: `conv-r2-${r2Conv}`,
          response: `response-r2-${r2Conv}`,
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 10,
        });
      },
      summarizeTurn: async (opts) => {
        const summary = r2Summaries[r2SumIdx] ?? "unexpected";
        r2SumIdx += 1;

        return await Promise.resolve({
          ok: true,
          conversationId: opts.conversationId,
          summary,
          stderr: "",
          durationSeconds: 1,
          numTurns: 1,
        });
      },
    });

    const r2Res = await executeIssue(
      ["72"],
      { resume: true, fromStep: "implement" },
      makeHost(r2Transport).host
    );

    expect(r2Res.exitCode).toBe(0);
    expect(r2Transport.promptCalls).toHaveLength(2);

    const r2ImplPrompt = r2Transport.promptCalls[0]?.promptText ?? "";
    expect(r2ImplPrompt).toContain("PLAN-SUMMARY-R1");
    expect(r2ImplPrompt).toContain('name="check"');
    expect(r2ImplPrompt).not.toContain("IMPL-SUMMARY-R1");
    expect(r2ImplPrompt).not.toContain("SHIP-SUMMARY-R1");

    const r2ShipPrompt = r2Transport.promptCalls[1]?.promptText ?? "";
    expect(r2ShipPrompt).toContain("PLAN-SUMMARY-R1");
    expect(r2ShipPrompt).toContain('name="check"');
    expect(r2ShipPrompt).toContain("IMPL-SUMMARY-R2");
    expect(r2ShipPrompt).not.toContain("IMPL-SUMMARY-R1");
    expect(r2ShipPrompt).not.toContain("SHIP-SUMMARY-R1");

    // R3: chained replay from "ship" on R2 — must see IMPL-SUMMARY-R2 (not R1) and NO prior SHIP summaries
    const r3Transport = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-r3-1",
          response: "response-r3-1",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 10,
        }),
      summarizeTurn: async (opts) =>
        await Promise.resolve({
          ok: true,
          conversationId: opts.conversationId,
          summary: "SHIP-SUMMARY-R3",
          stderr: "",
          durationSeconds: 1,
          numTurns: 1,
        }),
    });

    const r3Res = await executeIssue(
      ["72"],
      { resume: true, fromStep: "ship" },
      makeHost(r3Transport).host
    );

    expect(r3Res.exitCode).toBe(0);
    expect(r3Transport.promptCalls).toHaveLength(1);

    const r3ShipPrompt = r3Transport.promptCalls[0]?.promptText ?? "";
    expect(r3ShipPrompt).toContain("PLAN-SUMMARY-R1");
    expect(r3ShipPrompt).toContain('name="check"');
    expect(r3ShipPrompt).toContain("IMPL-SUMMARY-R2");
    expect(r3ShipPrompt).not.toContain("IMPL-SUMMARY-R1");
    expect(r3ShipPrompt).not.toContain("SHIP-SUMMARY-R1");
    expect(r3ShipPrompt).not.toContain("SHIP-SUMMARY-R2");
  });

  it("handles shared Conversation Mode --from-step: fresh conversation at Step 1, session/resume + undelivered pre-cutoff command context at Step 2+", async () => {
    const projectRoot = makeTempDir("hopper-from-step-shared-");
    const dbPath = path.join(projectRoot, "runs.db");

    writeHopperConfig(
      projectRoot,
      createInPlaceConfig({
        sharedPipe: {
          conversation: "shared",
          steps: [
            {
              name: "plan",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Plan #{{issue.number}}" },
            },
            {
              name: "check1",
              type: "command",
              command: "echo check1",
              timeoutSeconds: 30,
              addToContext: { mode: "basic" },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
            {
              name: "implement",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Implement #{{issue.number}}" },
            },
            {
              name: "check2",
              type: "command",
              command: "echo check2",
              timeoutSeconds: 30,
              addToContext: { mode: "basic" },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
            {
              name: "ship",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Ship #{{issue.number}}" },
            },
          ],
        },
      })
    );

    using store = createRunStore({ dbPath });

    const makeHost = (
      transport: ReturnType<typeof createFakeAgyTurnTransport>
    ) =>
      createFakeRunHost({
        cwd: projectRoot,
        store: { kind: "borrowed", store },
        agy: {
          readiness: createReadyAgyReadiness(),
          transport: transport.transport,
        },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchIssueContext: async () =>
            await Promise.resolve({ ok: true, context: makeIssueContext(73) }),
        },
        shell: {
          runCommandProcess: async (command) =>
            await Promise.resolve({
              status: "exited",
              exitCode: 0,
              stdout: command,
              stderr: "",
            }),
        },
      });

    // R1: complete all 5 steps in shared conversation "conv-shared-1"
    const r1Transport = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-shared-1",
          response: "done",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 10,
        }),
    });

    const r1Res = await executeIssue(["73"], {}, makeHost(r1Transport).host);
    expect(r1Res.exitCode).toBe(0);

    const [r1Header] = store.listRuns({
      repo: "acme/widgets",
      issueNumber: 73,
    });

    expect(r1Header).toBeDefined();

    // Replay from "ship" (Step 5): reuse conv-shared-1, deliver ONLY check2 (not check1), no Issue Preamble
    const shipTransport = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-shared-1",
          response: "shipped",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 10,
        }),
    });

    const shipRes = await executeIssue(
      ["73"],
      { resume: true, run: r1Header?.id, fromStep: "ship" },
      makeHost(shipTransport).host
    );

    expect(shipRes.exitCode).toBe(0);
    expect(shipTransport.promptCalls).toHaveLength(1);
    expect(shipTransport.promptCalls[0]?.conversationId).toBe("conv-shared-1");
    expect(shipTransport.promptCalls[0]?.promptText).not.toContain(
      "<hopper-issue"
    );
    expect(shipTransport.promptCalls[0]?.promptText).toContain('name="check2"');
    expect(shipTransport.promptCalls[0]?.promptText).not.toContain(
      'name="check1"'
    );

    // Replay from "implement" (Step 3): reuse conv-shared-1, deliver ONLY check1 (not post-cutoff check2)
    const implTransport = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-shared-1",
          response: "ok",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 10,
        }),
    });

    const implRes = await executeIssue(
      ["73"],
      { resume: true, run: r1Header?.id, fromStep: "implement" },
      makeHost(implTransport).host
    );

    expect(implRes.exitCode).toBe(0);
    expect(implTransport.promptCalls).toHaveLength(2);
    expect(implTransport.promptCalls[0]?.conversationId).toBe("conv-shared-1");
    expect(implTransport.promptCalls[0]?.promptText).toContain('name="check1"');
    expect(implTransport.promptCalls[0]?.promptText).not.toContain(
      'name="check2"'
    );

    // Replay from "plan" (Step 1): fresh conversation (no conversationId), includes Issue Preamble, no prior command entries
    const step1Transport = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-shared-fresh",
          response: "fresh",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 10,
        }),
    });

    const step1Res = await executeIssue(
      ["73"],
      { resume: true, run: r1Header?.id, fromStep: "plan" },
      makeHost(step1Transport).host
    );

    expect(step1Res.exitCode).toBe(0);
    expect(step1Transport.promptCalls).toHaveLength(3);
    expect(step1Transport.promptCalls[0]?.conversationId).toBeUndefined();
    expect(step1Transport.promptCalls[0]?.promptText).toContain(
      "<hopper-issue"
    );
    expect(step1Transport.promptCalls[0]?.promptText).not.toContain(
      'name="check1"'
    );
    expect(step1Transport.promptCalls[0]?.promptText).not.toContain(
      'name="check2"'
    );
  });

  it("resumes only summarization on plain --resume after prompt-summarization-failed, but re-runs full step on --from-step", async () => {
    const projectRoot = makeTempDir("hopper-resume-sum-only-");
    const dbPath = path.join(projectRoot, "runs.db");

    writeHopperConfig(
      projectRoot,
      createInPlaceConfig({
        iso: {
          conversation: "isolated",
          steps: [
            {
              name: "plan",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Plan #{{issue.number}}" },
              addToContext: {
                mode: "summarize",
                model: "claude-sonnet-4",
                timeoutSeconds: 30,
              },
            },
            {
              name: "implement",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Implement #{{issue.number}}" },
              addToContext: {
                mode: "summarize",
                model: "claude-sonnet-4",
                timeoutSeconds: 30,
              },
            },
          ],
        },
      })
    );

    using store = createRunStore({ dbPath });

    const makeHost = (
      transport: ReturnType<typeof createFakeAgyTurnTransport>
    ) =>
      createFakeRunHost({
        cwd: projectRoot,
        store: { kind: "borrowed", store },
        agy: {
          readiness: createReadyAgyReadiness(),
          transport: transport.transport,
        },
        github: {
          detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
          resolveAuth: async () => await Promise.resolve(TEST_AUTH),
          fetchIssueContext: async () =>
            await Promise.resolve({ ok: true, context: makeIssueContext(74) }),
        },
      });

    // 1. R1: "plan" main turn succeeds, then summarization fails
    const r1Transport = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-plan-1",
          response: "Detailed plan output from R1",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 25,
        }),
      summarizeTurn: async () =>
        await Promise.resolve({
          ok: false,
          kind: "agy-error",
          message: "Summarization quota hit",
          excerpt: null,
          exitCode: 1,
          status: null,
          finishedReason: null,
          agyError: null,
          deniedActions: [],
          stdout: "",
          stderr: "quota",
          humanWaitMs: 0,
          activeExecutionMs: 5,
        }),
    });

    const r1Res = await executeIssue(["74"], {}, makeHost(r1Transport).host);
    expect(r1Res.exitCode).toBe(1);

    const [r1Header] = store.listRuns({
      repo: "acme/widgets",
      issueNumber: 74,
    });

    if (r1Header === undefined) {
      throw new Error("Expected initial failed Run for issue #74");
    }

    expect(r1Header.status).toBe("failed");
    expect(r1Header.failure?.kind).toBe("prompt-summarization-failed");
    expect(r1Header.failure?.stepName).toBe("plan");

    // 2. Plain --resume: executes ONLY summarization for "plan" (reusing conv-plan-1), then runs "implement"
    const resumeTransport = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-impl-2",
          response: "Implemented!",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 15,
        }),
      summarizeTurn: async (opts) =>
        await Promise.resolve({
          ok: true,
          conversationId: opts.conversationId,
          summary:
            opts.conversationId === "conv-plan-1"
              ? "RESUMED-PLAN-SUMMARY"
              : "IMPL-SUMMARY",
          stderr: "",
          durationSeconds: 1,
          numTurns: 1,
        }),
    });

    const resumeRes = await executeIssue(
      ["74"],
      { resume: true },
      makeHost(resumeTransport).host
    );

    expect(resumeRes.exitCode).toBe(0);
    // Main turn for "plan" must NOT be re-run; only "implement" runs promptTurn
    expect(resumeTransport.promptCalls).toHaveLength(1);
    expect(resumeTransport.promptCalls[0]?.promptText).toContain(
      "Implement #74"
    );
    expect(resumeTransport.promptCalls[0]?.promptText).toContain(
      "RESUMED-PLAN-SUMMARY"
    );

    expect(resumeTransport.summarizeCalls).toHaveLength(2);
    expect(resumeTransport.summarizeCalls[0]?.conversationId).toBe(
      "conv-plan-1"
    );
    expect(resumeTransport.summarizeCalls[1]?.conversationId).toBe(
      "conv-impl-2"
    );

    const resumedRunHeader = store
      .listRuns({ repo: "acme/widgets", issueNumber: 74 })
      .find((run) => run.resumedFromRunId === r1Header.id);

    if (resumedRunHeader === undefined) {
      throw new Error("Expected resumed Run for issue #74");
    }

    expect(resumedRunHeader.status).toBe("succeeded");
    const resumedRunFull = store.getRun(resumedRunHeader.id);

    if (resumedRunFull === null) {
      throw new Error("Expected full resumed Run record");
    }

    expect(resumedRunFull.steps).toHaveLength(2);
    const [resumedPlanStep] = resumedRunFull.steps;
    expect(resumedPlanStep?.stepName).toBe("plan");
    expect(resumedPlanStep?.status).toBe("succeeded");

    if (resumedPlanStep?.detail.stepType === "prompt") {
      expect(resumedPlanStep.detail.conversationId).toBe("conv-plan-1");
      expect(resumedPlanStep.detail.response?.text).toBe(
        "Detailed plan output from R1"
      );
      expect(resumedPlanStep.detail.summarization?.status).toBe("succeeded");
    }

    // 3. Explicit --from-step plan targeting R1: re-runs full "plan" step from scratch!
    let fullPromptCount = 0;

    const fromStepTransport = createFakeAgyTurnTransport({
      promptTurn: async () => {
        fullPromptCount += 1;

        return await Promise.resolve({
          ok: true,
          conversationId: `conv-from-step-${fullPromptCount}`,
          response: `full-response-${fullPromptCount}`,
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 10,
        });
      },
      summarizeTurn: async (opts) =>
        await Promise.resolve({
          ok: true,
          conversationId: opts.conversationId,
          summary: `summary-for-${opts.conversationId}`,
          stderr: "",
          durationSeconds: 1,
          numTurns: 1,
        }),
    });

    const fromStepRes = await executeIssue(
      ["74"],
      { resume: true, run: r1Header.id, fromStep: "plan" },
      makeHost(fromStepTransport).host
    );

    expect(fromStepRes.exitCode).toBe(0);
    expect(fromStepTransport.promptCalls).toHaveLength(2);
    expect(fromStepTransport.promptCalls[0]?.promptText).toContain("Plan #74");
    expect(fromStepTransport.summarizeCalls[0]?.conversationId).toBe(
      "conv-from-step-1"
    );
    expect(fromStepTransport.promptCalls[1]?.promptText).toContain(
      "summary-for-conv-from-step-1"
    );
  });

  it("reconstructs isolated addToContext mode response entries on --resume with redaction, maxChars tail truncation, and Agent Questions", async () => {
    const projectRoot = makeTempDir("hopper-resume-iso-response-");
    const dbPath = path.join(projectRoot, "runs.sqlite");
    const secretToken = "ghp_resume_iso_secret_12345";

    const config = createInPlaceConfig({
      iso: {
        conversation: "isolated",
        steps: [
          {
            name: "verify",
            type: "prompt",
            model: "claude-sonnet-4",
            permissions: "plan",
            timeoutSeconds: 60,
            prompt: { source: "inline", text: "Verify #{{issue.number}}" },
            addToContext: { mode: "response", maxChars: 43 },
          },
          {
            name: "check",
            type: "command",
            command: "echo check-ok",
            timeoutSeconds: 30,
            addToContext: { mode: "basic" },
            onSuccess: { action: "continue" },
            onFail: { action: "stop", outcome: "fail" },
          },
          {
            name: "ship",
            type: "prompt",
            model: "claude-sonnet-4",
            permissions: "plan",
            timeoutSeconds: 60,
            prompt: { source: "inline", text: "Ship #{{issue.number}}" },
            addToContext: { mode: "none" },
          },
        ],
      },
    });

    writeHopperConfig(projectRoot, config);

    using store = createRunStore({ dbPath });

    const authWithSecret: ResolvedGitHubAuth = {
      kind: "token",
      token: secretToken,
      source: "gh-token-env",
    };

    const run1Transport = createFakeAgyTurnTransport({
      promptTurn: async (opts) => {
        await opts.onAgentQuestion?.({
          round: 1,
          message: "Confirm target",
          precedingContext: "Confirm target",
          signal: new AbortController().signal,
          questions: [
            {
              index: 0,
              prompt: "Target environment?",
              selectionMode: "single",
              options: [{ value: "prod", title: "Production" }],
              allowOther: false,
            },
          ],
        });

        return {
          ok: true,
          conversationId: "conv-iso-verify",
          response: `  Verbose preamble ${secretToken}\n## Acceptance Criteria Verdicts\n- AC1: PASS  `,
          stderr: "",
          humanWaitMs: 5,
          activeExecutionMs: 25,
        };
      },
    });

    const host1 = createFakeRunHost({
      cwd: projectRoot,
      clock: { now: () => new Date("2026-05-02T10:00:00.000Z") },
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        isCI: false,
        promptAgentQuestions: async () =>
          await Promise.resolve({
            status: "completed",
            scrollbackLines: [],
            answers: [
              {
                questionIndex: 0,
                status: "answered",
                selectedValues: ["prod"],
                otherText: null,
              },
            ],
          }),
      },
      store: { kind: "borrowed", store },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: run1Transport.transport,
      },
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
        resolveAuth: async () => await Promise.resolve(authWithSecret),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext(75) }),
      },
      shell: {
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 1,
            stdout: "",
            stderr: "check failed",
          }),
      },
    });

    const run1Res = await executeIssue(["75"], {}, host1.host);
    expect(run1Res.exitCode).toBe(1);
    expect(run1Transport.summarizeCalls).toHaveLength(0);

    const run2Transport = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-iso-ship",
          response: "Shipped",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 15,
        }),
    });

    const host2 = createFakeRunHost({
      cwd: projectRoot,
      clock: { now: () => new Date("2026-05-02T10:05:00.000Z") },
      store: { kind: "borrowed", store },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: run2Transport.transport,
      },
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
        resolveAuth: async () => await Promise.resolve(authWithSecret),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext(75) }),
      },
      shell: {
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 0,
            stdout: "check-ok",
            stderr: "",
          }),
      },
    });

    const run2Res = await executeIssue(["75"], { resume: true }, host2.host);
    expect(run2Res.exitCode).toBe(0);
    expect(run2Transport.summarizeCalls).toHaveLength(0);
    expect(run2Transport.promptCalls).toHaveLength(1);

    const shipPrompt = run2Transport.promptCalls[0]?.promptText ?? "";
    expect(shipPrompt).not.toContain(secretToken);
    expect(shipPrompt).toContain(
      [
        "<hopper-run-context>",
        '<step-context name="verify" type="prompt" visit="1">',
        "[... truncated 28 chars ...]",
        "## Acceptance Criteria Verdicts",
        "- AC1: PASS",
        "<agent-questions>",
        '<exchange round="1">',
        '<question prompt="Target environment?">Production</question>',
        "</exchange>",
        "</agent-questions>",
        "</step-context>",
        '<step-context name="check" type="command" visit="1" attempts="1" status="succeeded" exit-code="0">',
      ].join("\n")
    );
  });

  it("reconstructs shared addToContext mode response entries on --resume and advances sharedDeliveredCursor past them", async () => {
    const projectRoot = makeTempDir("hopper-resume-shared-response-");
    const dbPath = path.join(projectRoot, "runs.sqlite");
    const secretToken = "ghp_resume_shared_secret_67890";

    const config = createInPlaceConfig({
      sh: {
        conversation: "shared",
        steps: [
          {
            name: "verify",
            type: "prompt",
            model: "claude-sonnet-4",
            permissions: "plan",
            timeoutSeconds: 60,
            prompt: { source: "inline", text: "Verify #{{issue.number}}" },
            addToContext: { mode: "response", maxChars: 13 },
          },
          {
            name: "check",
            type: "command",
            command: "echo check-ok",
            timeoutSeconds: 30,
            addToContext: { mode: "basic" },
            onSuccess: { action: "continue" },
            onFail: { action: "stop", outcome: "fail" },
          },
          {
            name: "followUp",
            type: "prompt",
            model: "claude-sonnet-4",
            permissions: "plan",
            timeoutSeconds: 60,
            prompt: { source: "inline", text: "Follow up #{{issue.number}}" },
          },
        ],
      },
    });

    writeHopperConfig(projectRoot, config);

    using store = createRunStore({ dbPath });

    const authWithSecret: ResolvedGitHubAuth = {
      kind: "token",
      token: secretToken,
      source: "gh-token-env",
    };

    const run1Transport = createFakeAgyTurnTransport({
      promptTurn: async (opts) => {
        await opts.onAgentQuestion?.({
          round: 1,
          message: "Confirm scope",
          precedingContext: "Confirm scope",
          signal: new AbortController().signal,
          questions: [
            {
              index: 0,
              prompt: "Ship docs too?",
              selectionMode: "single",
              options: [{ value: "no", title: "No" }],
              allowOther: false,
            },
          ],
        });

        return {
          ok: true,
          conversationId: "conv-shared-76",
          response: `  Prefix ${secretToken}\nVERDICT: PASS  `,
          stderr: "",
          humanWaitMs: 5,
          activeExecutionMs: 25,
        };
      },
    });

    const host1 = createFakeRunHost({
      cwd: projectRoot,
      clock: { now: () => new Date("2026-05-03T10:00:00.000Z") },
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        isCI: false,
        promptAgentQuestions: async () =>
          await Promise.resolve({
            status: "completed",
            scrollbackLines: [],
            answers: [
              {
                questionIndex: 0,
                status: "answered",
                selectedValues: ["no"],
                otherText: null,
              },
            ],
          }),
      },
      store: { kind: "borrowed", store },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: run1Transport.transport,
      },
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
        resolveAuth: async () => await Promise.resolve(authWithSecret),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext(76) }),
      },
      shell: {
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 1,
            stdout: "",
            stderr: "check failed",
          }),
      },
    });

    const run1Res = await executeIssue(["76"], {}, host1.host);
    expect(run1Res.exitCode).toBe(1);

    // Inspect reconstructed initialState directly from the persisted Run Store lineage
    const [r1Header] = store.listRuns({
      repo: "acme/widgets",
      issueNumber: 76,
    });

    const r1Full = r1Header === undefined ? null : store.getRun(r1Header.id);

    if (r1Full === null) {
      throw new Error("Expected persisted Run 1 for issue #76");
    }

    const pipeline = config.pipelines.sh;

    if (pipeline === undefined) {
      throw new Error("Expected shared pipeline");
    }

    const reconstructed = reconstructResumeInitialState({
      lineage: [r1Full],
      pipeline,
      startStepName: "check",
      redactor: createSecretRedactor({ literals: [secretToken] }),
    });

    expect(reconstructed.sharedConversationId).toBe("conv-shared-76");
    expect(reconstructed.runContext).toEqual([
      {
        type: "prompt",
        stepName: "verify",
        visit: 1,
        summary: "[... truncated 18 chars ...]\nVERDICT: PASS",
        agentQuestions: [
          {
            round: 1,
            questions: [
              {
                prompt: "Ship docs too?",
                answer: { status: "answered", value: "No" },
              },
            ],
          },
        ],
      },
    ]);
    expect(reconstructed.sharedDeliveredCursor).toBe(1);

    // Now execute --resume end-to-end: followUp resumes conv-shared-76 and gets ONLY check (not duplicate verify)
    const run2Transport = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-shared-76",
          response: "Followed up",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 15,
        }),
    });

    const host2 = createFakeRunHost({
      cwd: projectRoot,
      clock: { now: () => new Date("2026-05-03T10:05:00.000Z") },
      store: { kind: "borrowed", store },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: run2Transport.transport,
      },
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
        resolveAuth: async () => await Promise.resolve(authWithSecret),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext(76) }),
      },
      shell: {
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 0,
            stdout: "check-ok",
            stderr: "",
          }),
      },
    });

    const run2Res = await executeIssue(["76"], { resume: true }, host2.host);
    expect(run2Res.exitCode).toBe(0);
    expect(run2Transport.promptCalls).toHaveLength(1);
    expect(run2Transport.promptCalls[0]?.conversationId).toBe("conv-shared-76");

    const followUpPrompt = run2Transport.promptCalls[0]?.promptText ?? "";
    expect(followUpPrompt).toContain('<step-context name="check"');
    expect(followUpPrompt).not.toContain('name="verify"');
  });
});

const makeMixedHost = (params: {
  projectRoot: string;
  timestamp: string;
  store: RunStore;
  transport: AgyTurnTransport;
  issueNumber: number;
  runCommandProcess?: ShellCommandProcessRunner;
}) =>
  createFakeRunHost({
    cwd: params.projectRoot,
    clock: { now: () => new Date(params.timestamp) },
    store: { kind: "borrowed", store: params.store },
    agy: {
      readiness: createReadyAgyReadiness(),
      transport: params.transport,
    },
    github: {
      detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
      resolveAuth: async () => await Promise.resolve(TEST_AUTH),
      fetchIssueContext: async () =>
        await Promise.resolve({
          ok: true,
          context: makeIssueContext(params.issueNumber),
        }),
    },
    shell: {
      runCommandProcess:
        params.runCommandProcess ?? defaultShellCommandProcessRunner,
    },
  });

describe("hopper issue --resume — mixed shared/isolated runs", () => {
  it("ignores isolated-override prompt step conversationId when discovering sharedConversationId and preserves legacy fallback", async () => {
    const projectRoot = makeTempDir("hopper-resume-mixed-shared-conv-");
    const dbPath = path.join(makeTempDir("hopper-resume-mixed-db-"), "runs.db");

    const config: HopperConfig = {
      version: HOPPER_CONFIG_VERSION,
      defaultPipeline: "mixed",
      workspace: { mode: "in-place" },
      flow: BASE_FLOW_CONFIG,
      pipelines: {
        mixed: {
          conversation: "shared",
          steps: [
            {
              name: "prep",
              type: "prompt",
              conversation: "isolated",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Prepare plan" },
              addToContext: { mode: "response" },
            },
            {
              name: "implement",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "auto",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Implement feature" },
            },
          ],
        },
      },
    };

    writeHopperConfig(projectRoot, config);

    const store = createRunStore({ dbPath });
    let run1Id: string;

    try {
      // Run 1: isolated `prep` succeeds with conv-iso-prep, then shared `implement` fails before establishing a session
      let run1Call = 0;

      const run1Transport = createFakeAgyTurnTransport({
        promptTurn: async () => {
          run1Call += 1;

          if (run1Call === 1) {
            return await Promise.resolve({
              ok: true,
              conversationId: "conv-iso-prep",
              response: "Prep notes",
              stderr: "",
              humanWaitMs: 0,
              activeExecutionMs: 10,
            });
          }

          return await Promise.resolve({
            ok: false,
            kind: "spawn-error",
            message: "agy crashed before session",
            exitCode: 1,
            status: null,
            finishedReason: null,
            agyError: null,
            deniedActions: [],
            excerpt: null,
            stdout: "",
            stderr: "boom",
            conversationId: null,
            humanWaitMs: 0,
            activeExecutionMs: 5,
          });
        },
      });

      const host1 = makeMixedHost({
        projectRoot,
        timestamp: "2026-05-04T10:00:00.000Z",
        store,
        transport: run1Transport.transport,
        issueNumber: 80,
      });

      const run1Res = await executeIssue(["80"], {}, host1.host);
      expect(run1Res.exitCode).toBe(1);

      // Run 2 (--resume): `implement` must NOT inherit conv-iso-prep; it starts a fresh shared conversation with preamble + prep context
      const run2Transport = createFakeAgyTurnTransport({
        promptTurn: async () =>
          await Promise.resolve({
            ok: true,
            conversationId: "conv-shared-real",
            response: "Implemented",
            stderr: "",
            humanWaitMs: 0,
            activeExecutionMs: 15,
          }),
      });

      const host2 = makeMixedHost({
        projectRoot,
        timestamp: "2026-05-04T10:05:00.000Z",
        store,
        transport: run2Transport.transport,
        issueNumber: 80,
      });

      const run2Res = await executeIssue(["80"], { resume: true }, host2.host);
      expect(run2Res.exitCode).toBe(0);
      expect(run2Transport.promptCalls).toHaveLength(1);
      expect(run2Transport.promptCalls[0]?.conversationId).toBeUndefined();

      const implPrompt = run2Transport.promptCalls[0]?.promptText ?? "";
      expect(implPrompt).toContain('<hopper-issue number="80"');
      expect(implPrompt).toContain(
        '<step-context name="prep" type="prompt" visit="1">\nPrep notes\n</step-context>'
      );

      // Verify legacy row fallback: strip per-step `conversation` from Run 1's prep step and clear shared_conversation_id,
      // then verify reconstructing from that legacy row falls back to run.conversation ("shared") and discovers its conversationId.
      const runs = store.listRuns({ repo: "acme/widgets" });
      const run1Header = runs.find((run) => run.resumedFromRunId === null);

      if (run1Header === undefined) {
        throw new Error("Expected Run 1 header");
      }

      run1Id = run1Header.id;
    } finally {
      store.close();
    }

    const rawDb = new Database(dbPath);

    try {
      const stepRow = rawDb
        .query<{ sequence: number; detail_json: string }, [string, string]>(
          "SELECT sequence, detail_json FROM run_steps WHERE run_id = ? AND step_name = ?"
        )
        .get(run1Id, "prep");

      if (stepRow === null) {
        throw new Error("Expected prep step row");
      }

      const parsedDetail = RunStepDetailSchema.parse(
        JSON.parse(stepRow.detail_json)
      );

      if (parsedDetail.stepType !== "prompt") {
        throw new Error("Expected prompt step detail");
      }

      const { conversation: _omittedConversation, ...legacyDetail } =
        parsedDetail;

      rawDb
        .query(
          "UPDATE run_steps SET detail_json = ? WHERE run_id = ? AND sequence = ?"
        )
        .run(JSON.stringify(legacyDetail), run1Id, stepRow.sequence);
      rawDb
        .query("UPDATE runs SET shared_conversation_id = NULL WHERE id = ?")
        .run(run1Id);
    } finally {
      rawDb.close();
    }

    using reopenedStore = createRunStore({ dbPath });
    const legacyRun1 = reopenedStore.getRun(run1Id);

    if (legacyRun1 === null) {
      throw new Error("Expected legacy Run 1");
    }

    const pipeline = config.pipelines.mixed;

    if (pipeline === undefined) {
      throw new Error("Expected mixed pipeline");
    }

    const reconstructed = reconstructResumeInitialState({
      lineage: [legacyRun1],
      pipeline,
      startStepName: "implement",
      redactor: createSecretRedactor({ literals: [] }),
    });

    expect(reconstructed.sharedConversationId).toBe("conv-iso-prep");
    expect(reconstructed.sharedDeliveredCursor).toBe(1);
  });

  it("reconstructs response and summarize entries and advances sharedDeliveredCursor only on shared prompt steps", async () => {
    const projectRoot = makeTempDir("hopper-resume-mixed-cursor-");

    const dbPath = path.join(
      makeTempDir("hopper-resume-cursor-db-"),
      "runs.db"
    );

    using store = createRunStore({ dbPath });

    const config: HopperConfig = {
      version: HOPPER_CONFIG_VERSION,
      defaultPipeline: "mixed",
      workspace: { mode: "in-place" },
      flow: BASE_FLOW_CONFIG,
      pipelines: {
        mixed: {
          conversation: "shared",
          steps: [
            {
              name: "implement",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "auto",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Implement #{{issue.number}}" },
              addToContext: { mode: "response", maxChars: 12 },
            },
            {
              name: "checks",
              type: "command",
              command: "echo ok",
              timeoutSeconds: 60,
              addToContext: { mode: "basic" },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
            {
              name: "audit",
              type: "prompt",
              conversation: "isolated",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Audit changes" },
              addToContext: {
                mode: "summarize",
                model: "claude-sonnet-4",
                timeoutSeconds: 60,
              },
            },
            {
              name: "refine",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "auto",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Refine based on audit" },
            },
            {
              name: "ship",
              type: "prompt",
              conversation: "isolated",
              model: "claude-sonnet-4",
              permissions: "auto",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Ship PR" },
            },
          ],
        },
      },
    };

    writeHopperConfig(projectRoot, config);

    // Run 1: implement (shared) -> checks (cmd) -> audit (isolated + summarize) -> refine (shared, fails)
    let run1PromptCall = 0;

    const run1Transport = createFakeAgyTurnTransport({
      promptTurn: async () => {
        run1PromptCall += 1;

        if (run1PromptCall === 1) {
          return await Promise.resolve({
            ok: true,
            conversationId: "conv-shared-81",
            response: "Prefix text\nVERDICT: OK",
            stderr: "",
            humanWaitMs: 0,
            activeExecutionMs: 10,
          });
        }

        if (run1PromptCall === 2) {
          return await Promise.resolve({
            ok: true,
            conversationId: "conv-iso-audit",
            response: "Full audit report",
            stderr: "",
            humanWaitMs: 0,
            activeExecutionMs: 10,
          });
        }

        return await Promise.resolve({
          ok: false,
          kind: "agy-error",
          message: "refine failed",
          exitCode: 1,
          status: "error",
          finishedReason: null,
          agyError: null,
          deniedActions: [],
          excerpt: null,
          stdout: "",
          stderr: "err",
          conversationId: "conv-shared-81",
          humanWaitMs: 0,
          activeExecutionMs: 5,
        });
      },
      summarizeTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-iso-audit",
          summary: "Audit summary",
          stderr: "",
          durationSeconds: 1,
          numTurns: 1,
        }),
    });

    const host1 = makeMixedHost({
      projectRoot,
      timestamp: "2026-05-04T11:00:00.000Z",
      store,
      transport: run1Transport.transport,
      issueNumber: 81,
      runCommandProcess: async () =>
        await Promise.resolve({
          status: "exited",
          exitCode: 0,
          stdout: "ok",
          stderr: "",
        }),
    });

    const run1Res = await executeIssue(["81"], {}, host1.host);
    expect(run1Res.exitCode).toBe(1);

    // Run 2 (--resume): resumes at `refine` (shared) then runs `ship` (isolated)
    let run2PromptCall = 0;

    const run2Transport = createFakeAgyTurnTransport({
      promptTurn: async () => {
        run2PromptCall += 1;

        if (run2PromptCall === 1) {
          return await Promise.resolve({
            ok: true,
            conversationId: "conv-shared-81",
            response: "Refined",
            stderr: "",
            humanWaitMs: 0,
            activeExecutionMs: 10,
          });
        }

        return await Promise.resolve({
          ok: true,
          conversationId: "conv-iso-ship",
          response: "Shipped",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 10,
        });
      },
    });

    const host2 = makeMixedHost({
      projectRoot,
      timestamp: "2026-05-04T11:05:00.000Z",
      store,
      transport: run2Transport.transport,
      issueNumber: 81,
    });

    const run2Res = await executeIssue(["81"], { resume: true }, host2.host);
    expect(run2Res.exitCode).toBe(0);
    expect(run2Transport.promptCalls).toHaveLength(2);

    const [refineCall, shipCall] = run2Transport.promptCalls;

    // refine (shared): resumes conv-shared-81, receives checks + audit incrementally, NOT duplicate implement
    expect(refineCall?.conversationId).toBe("conv-shared-81");
    expect(refineCall?.promptText).not.toContain("<hopper-issue");
    expect(refineCall?.promptText).toContain('<step-context name="checks"');
    expect(refineCall?.promptText).toContain(
      '<step-context name="audit" type="prompt" visit="1">\nAudit summary\n</step-context>'
    );
    expect(refineCall?.promptText).not.toContain('name="implement"');

    // ship (isolated): fresh conversation, receives preamble + full context (implement + checks + audit)
    expect(shipCall?.conversationId).toBeUndefined();
    expect(shipCall?.promptText).toContain('<hopper-issue number="81"');
    expect(shipCall?.promptText).toContain('name="implement"');
    expect(shipCall?.promptText).toContain("VERDICT: OK");
    expect(shipCall?.promptText).toContain('name="checks"');
    expect(shipCall?.promptText).toContain('name="audit"');
    expect(shipCall?.promptText).toContain("Audit summary");
  });

  it("replays only summarization on --resume when an isolated-override step fails during summarization (first step and mid-pipeline)", async () => {
    const projectRoot = makeTempDir("hopper-resume-mixed-sum-only-");
    const dbPath = path.join(makeTempDir("hopper-resume-sum-db-"), "runs.db");
    using store = createRunStore({ dbPath });

    const config: HopperConfig = {
      version: HOPPER_CONFIG_VERSION,
      defaultPipeline: "firstIso",
      workspace: { mode: "in-place" },
      flow: BASE_FLOW_CONFIG,
      pipelines: {
        firstIso: {
          conversation: "shared",
          steps: [
            {
              name: "prep",
              type: "prompt",
              conversation: "isolated",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: {
                source: "inline",
                text: "Prep issue #{{issue.number}}",
              },
              addToContext: {
                mode: "summarize",
                model: "claude-sonnet-4",
                timeoutSeconds: 60,
              },
            },
            {
              name: "implement",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "auto",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Implement" },
            },
          ],
        },
        midIso: {
          conversation: "shared",
          steps: [
            {
              name: "implement",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "auto",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Implement" },
            },
            {
              name: "audit",
              type: "prompt",
              conversation: "isolated",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Audit" },
              addToContext: {
                mode: "summarize",
                model: "claude-sonnet-4",
                timeoutSeconds: 60,
              },
            },
            {
              name: "refine",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "auto",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Refine" },
            },
          ],
        },
      },
    };

    writeHopperConfig(projectRoot, config);

    // Case A: First step is isolated-override and fails during summarization
    const firstRun1Transport = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-iso-prep-82",
          response: "Preserved prep response",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 20,
        }),
      summarizeTurn: async () =>
        await Promise.resolve({
          ok: false,
          kind: "agy-error",
          message: "summarizer timed out",
          exitCode: 1,
          status: "error",
          finishedReason: null,
          agyError: null,
          deniedActions: [],
          excerpt: null,
          stdout: "",
          stderr: "sum err",
          conversationId: "conv-iso-prep-82",
          humanWaitMs: 0,
          activeExecutionMs: 5,
        }),
    });

    const firstHost1 = makeMixedHost({
      projectRoot,
      timestamp: "2026-05-04T12:00:00.000Z",
      store,
      transport: firstRun1Transport.transport,
      issueNumber: 82,
    });

    const firstRun1Res = await executeIssue(["82"], {}, firstHost1.host);
    expect(firstRun1Res.exitCode).toBe(1);

    const firstRun2Transport = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-shared-82",
          response: "Implemented #82",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 10,
        }),
      summarizeTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-iso-prep-82",
          summary: "Prep summary after retry",
          stderr: "",
          durationSeconds: 1,
          numTurns: 1,
        }),
    });

    const firstHost2 = makeMixedHost({
      projectRoot,
      timestamp: "2026-05-04T12:05:00.000Z",
      store,
      transport: firstRun2Transport.transport,
      issueNumber: 82,
    });

    const firstRun2Res = await executeIssue(
      ["82"],
      { resume: true },
      firstHost2.host
    );

    expect(firstRun2Res.exitCode).toBe(0);
    // prep's main turn was NOT re-run; only summarizeTurn ran for prep, then promptTurn ran for implement
    expect(firstRun2Transport.summarizeCalls).toHaveLength(1);
    expect(firstRun2Transport.summarizeCalls[0]?.conversationId).toBe(
      "conv-iso-prep-82"
    );
    expect(firstRun2Transport.promptCalls).toHaveLength(1);
    expect(firstRun2Transport.promptCalls[0]?.conversationId).toBeUndefined();
    expect(firstRun2Transport.promptCalls[0]?.promptText).toContain(
      '<hopper-issue number="82"'
    );
    expect(firstRun2Transport.promptCalls[0]?.promptText).toContain(
      '<step-context name="prep" type="prompt" visit="1">\nPrep summary after retry\n</step-context>'
    );

    // Case B: Mid-pipeline isolated-override step fails during summarization after a shared step
    let midRun1Call = 0;

    const midRun1Transport = createFakeAgyTurnTransport({
      promptTurn: async () => {
        midRun1Call += 1;

        if (midRun1Call === 1) {
          return await Promise.resolve({
            ok: true,
            conversationId: "conv-shared-83",
            response: "Implemented #83",
            stderr: "",
            humanWaitMs: 0,
            activeExecutionMs: 10,
          });
        }

        return await Promise.resolve({
          ok: true,
          conversationId: "conv-iso-audit-83",
          response: "Preserved audit response",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 15,
        });
      },
      summarizeTurn: async () =>
        await Promise.resolve({
          ok: false,
          kind: "agy-error",
          message: "audit summarizer failed",
          exitCode: 1,
          status: "error",
          finishedReason: null,
          agyError: null,
          deniedActions: [],
          excerpt: null,
          stdout: "",
          stderr: "sum err",
          conversationId: "conv-iso-audit-83",
          humanWaitMs: 0,
          activeExecutionMs: 5,
        }),
    });

    const midHost1 = makeMixedHost({
      projectRoot,
      timestamp: "2026-05-04T12:10:00.000Z",
      store,
      transport: midRun1Transport.transport,
      issueNumber: 83,
    });

    const midRun1Res = await executeIssue(
      ["83"],
      { pipeline: "midIso" },
      midHost1.host
    );

    expect(midRun1Res.exitCode).toBe(1);

    const midRun2Transport = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-shared-83",
          response: "Refined #83",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 10,
        }),
      summarizeTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-iso-audit-83",
          summary: "Audit summary after retry",
          stderr: "",
          durationSeconds: 1,
          numTurns: 1,
        }),
    });

    const midHost2 = makeMixedHost({
      projectRoot,
      timestamp: "2026-05-04T12:15:00.000Z",
      store,
      transport: midRun2Transport.transport,
      issueNumber: 83,
    });

    const midRun2Res = await executeIssue(
      ["83"],
      { resume: true },
      midHost2.host
    );

    expect(midRun2Res.exitCode).toBe(0);
    // audit's main turn was NOT re-run; only summarizeTurn ran on conv-iso-audit-83,
    // and then refine resumed conv-shared-83 with audit's summary in context
    expect(midRun2Transport.summarizeCalls).toHaveLength(1);
    expect(midRun2Transport.summarizeCalls[0]?.conversationId).toBe(
      "conv-iso-audit-83"
    );
    expect(midRun2Transport.promptCalls).toHaveLength(1);
    expect(midRun2Transport.promptCalls[0]?.conversationId).toBe(
      "conv-shared-83"
    );
    expect(midRun2Transport.promptCalls[0]?.promptText).toContain(
      '<step-context name="audit" type="prompt" visit="1">\nAudit summary after retry\n</step-context>'
    );
  });

  it("allows toggling per-step conversation isolated between a failed shared Run and --resume while rejecting pipeline-level mode changes", async () => {
    const projectRoot = makeTempDir("hopper-resume-toggle-isolated-");

    const dbPath = path.join(
      makeTempDir("hopper-resume-toggle-db-"),
      "runs.db"
    );

    using store = createRunStore({ dbPath });

    const baseConfig: HopperConfig = {
      version: HOPPER_CONFIG_VERSION,
      defaultPipeline: "shipShared",
      workspace: { mode: "in-place" },
      flow: BASE_FLOW_CONFIG,
      pipelines: {
        shipShared: {
          conversation: "shared",
          steps: [
            {
              name: "verify",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Verify #{{issue.number}}" },
              addToContext: { mode: "response" },
            },
            {
              name: "ship",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "auto",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Ship #{{issue.number}}" },
            },
          ],
        },
      },
    };

    writeHopperConfig(projectRoot, baseConfig);

    // Run 1: verify succeeds in shared mode, ship fails in shared mode
    let run1Call = 0;

    const run1Transport = createFakeAgyTurnTransport({
      promptTurn: async () => {
        run1Call += 1;

        if (run1Call === 1) {
          return await Promise.resolve({
            ok: true,
            conversationId: "conv-shared-84",
            response: "## Acceptance Criteria Verdicts\nPASS",
            stderr: "",
            humanWaitMs: 0,
            activeExecutionMs: 10,
          });
        }

        return await Promise.resolve({
          ok: false,
          kind: "agy-error",
          message: "ship failed in shared mode",
          exitCode: 1,
          status: "error",
          finishedReason: null,
          agyError: null,
          deniedActions: [],
          excerpt: null,
          stdout: "",
          stderr: "err",
          conversationId: "conv-shared-84",
          humanWaitMs: 0,
          activeExecutionMs: 5,
        });
      },
    });

    const host1 = makeMixedHost({
      projectRoot,
      timestamp: "2026-05-04T13:00:00.000Z",
      store,
      transport: run1Transport.transport,
      issueNumber: 84,
    });

    const run1Res = await executeIssue(["84"], {}, host1.host);
    expect(run1Res.exitCode).toBe(1);

    // First verify pipeline-level shared -> isolated change is still rejected
    const pipelineLevelChangedConfig: HopperConfig = {
      ...baseConfig,
      pipelines: {
        shipShared: {
          conversation: "isolated",
          steps: [
            {
              name: "verify",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Verify #{{issue.number}}" },
              addToContext: { mode: "response" },
            },
            {
              name: "ship",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "auto",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Ship #{{issue.number}}" },
              addToContext: { mode: "none" },
            },
          ],
        },
      },
    };

    writeHopperConfig(projectRoot, pipelineLevelChangedConfig);

    const rejectedHost = makeMixedHost({
      projectRoot,
      timestamp: "2026-05-04T13:02:00.000Z",
      store,
      transport: createFakeAgyTurnTransport().transport,
      issueNumber: 84,
    });

    const rejectedRes = await executeIssue(
      ["84"],
      { resume: true },
      rejectedHost.host
    );

    expect(rejectedRes.exitCode).toBe(1);
    expect(rejectedHost.stderrLines.join("\n")).toContain(
      'changed Conversation Mode from "shared" to "isolated"'
    );

    // Now toggle ONLY per-step conversation: "isolated" on `ship` while keeping pipeline "shared"
    const toggledConfig: HopperConfig = {
      ...baseConfig,
      pipelines: {
        shipShared: {
          conversation: "shared",
          steps: [
            {
              name: "verify",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Verify #{{issue.number}}" },
              addToContext: { mode: "response" },
            },
            {
              name: "ship",
              type: "prompt",
              conversation: "isolated",
              model: "claude-sonnet-4",
              permissions: "auto",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Ship #{{issue.number}}" },
            },
          ],
        },
      },
    };

    writeHopperConfig(projectRoot, toggledConfig);

    const run2Transport = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-iso-ship-84",
          response: "Shipped PR",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 10,
        }),
    });

    const host2 = makeMixedHost({
      projectRoot,
      timestamp: "2026-05-04T13:05:00.000Z",
      store,
      transport: run2Transport.transport,
      issueNumber: 84,
    });

    const run2Res = await executeIssue(["84"], { resume: true }, host2.host);
    expect(run2Res.exitCode).toBe(0);
    expect(run2Transport.promptCalls).toHaveLength(1);
    expect(run2Transport.promptCalls[0]?.conversationId).toBeUndefined();

    const shipPrompt = run2Transport.promptCalls[0]?.promptText ?? "";
    expect(shipPrompt).toContain('<hopper-issue number="84"');
    expect(shipPrompt).toContain(
      '<step-context name="verify" type="prompt" visit="1">\n## Acceptance Criteria Verdicts\nPASS\n</step-context>'
    );
  });
});
