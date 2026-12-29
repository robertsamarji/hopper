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
import { defaultShellCommandProcessRunner } from "./command-runner.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import { HOPPER_CONFIG_VERSION } from "./hopper-config-schema.ts";
import type { HopperConfig } from "./hopper-config-schema.ts";
import { executeIssue } from "./issue.ts";
import { createRunStore, RunStoreError } from "./run-store.ts";
import { createFakeAgyReadiness } from "./testing/fake-agy-readiness.ts";
import { createFakeAgyTurnTransport } from "./testing/fake-agy-transport.ts";
import { createFakeRunHost } from "./testing/fake-run-host.ts";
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
  it("reuses preserved worktree without re-running copyFiles or setup, enforces missing-worktree fail-fast, and cleans up worktree + local ticket branch on clean resumed success", async () => {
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
            await Promise.resolve({ ok: true, context: makeIssueContext(42) }),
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
    expect(readFileSync(setupLogPath, "utf-8").trim().split("\n")).toHaveLength(
      1
    );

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
    expect(readFileSync(setupLogPath, "utf-8").trim().split("\n")).toHaveLength(
      1
    );
    expect(existsSync(firstWorktreePath)).toBe(true);

    // Resume again without --keep-worktree (targeting firstRun) cleans up reused worktree + local ticket branch!
    const cleanHost = makeHost();

    const cleanRes = await executeIssue(
      ["42"],
      { resume: true, run: firstRun.id },
      cleanHost.host
    );

    expect(cleanRes.exitCode).toBe(0);
    expect(readFileSync(setupLogPath, "utf-8").trim().split("\n")).toHaveLength(
      1
    );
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
  });

  it("fails fast with actionable --from-step error naming final step and preserved worktree on post-Run worktree hygiene failure", async () => {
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
            await Promise.resolve({ ok: true, context: makeIssueContext(55) }),
        },
        shell: {
          runCommandProcess: defaultShellCommandProcessRunner,
        },
      });

    // Run 1: step "ship" succeeds, post-Run hygiene catches dirty worktree and fails with workspace-failed
    const first = makeHost();
    const firstRes = await executeIssue(["55"], {}, first.host);
    expect(firstRes.exitCode).toBe(1);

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
  });

  it("resumes at Step 1 and provisions a fresh worktree when a Run failed during initial worktree provisioning", async () => {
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
  });

  it("migrates a legacy v2 SQLite Run Store and falls back to the deterministic legacy worktree path", async () => {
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
    writeFileSync(path.join(legacyWorktreePath, "legacy-marker.txt"), "kept\n");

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
  });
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
