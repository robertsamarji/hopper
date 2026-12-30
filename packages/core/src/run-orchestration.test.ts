import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import type { HopperConfig, Pipeline } from "./hopper-config-schema.ts";
import { normalizeSpinnerFactory } from "./run-host.ts";
import {
  createRunExecutionSession,
  createRunExitCodeHandoff,
  createRunSignalScope,
  isPromptCancelledError,
  resolveInterruptedExitCode,
  runAgyReadinessCheck,
  runInteractiveConfirmationGate,
  runProjectPreflight,
  withTtySpinner,
} from "./run-orchestration.ts";
import type {
  RunProgressSpinner,
  RunProgressSpinnerFactory,
} from "./run-progress-view.ts";
import { createRunStore, RunStoreError } from "./run-store.ts";
import type { RunStore } from "./run-store.ts";
import {
  EXIT_CANCELLED,
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_TERMINATED,
} from "./runtime.ts";
import { createFakeAgyReadiness } from "./testing/fake-agy-readiness.ts";
import {
  createFakeRunHost,
  createFakeSignalTarget,
} from "./testing/fake-run-host.ts";

const tempDirs: string[] = [];

const createTempProject = (
  config: HopperConfig,
  extraFiles: Record<string, string> = {}
): string => {
  const dir = mkdtempSync(
    path.join(os.tmpdir(), "hopper-run-orchestration-test-")
  );

  tempDirs.push(dir);

  writeFileSync(
    path.join(dir, "hopper.json"),
    JSON.stringify(config, null, 2),
    "utf-8"
  );

  for (const [relativePath, content] of Object.entries(extraFiles)) {
    const fullPath = path.join(dir, relativePath);
    mkdirSync(path.dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, "utf-8");
  }

  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();

    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const CI_PIPELINE: Pipeline = {
  conversation: "isolated",
  steps: [
    {
      name: "check",
      type: "command",
      command: "echo ok-{{issue.number}}",
      timeoutSeconds: 30,
      addToContext: { mode: "none" },
      onSuccess: { action: "continue" },
      onFail: { action: "stop", outcome: "fail" },
    },
  ],
};

const WORK_PIPELINE: Pipeline = {
  conversation: "shared",
  steps: [
    {
      name: "plan",
      type: "prompt",
      model: "claude-sonnet-4",
      permissions: "plan",
      timeoutSeconds: 60,
      prompt: { source: "file", path: "prompts/plan.md" },
    },
  ],
};

const COMMAND_ONLY_CONFIG: HopperConfig = {
  version: 1,
  defaultPipeline: "ci",
  workspace: { mode: "in-place" },
  flow: {
    includeLabels: { mode: "all" },
    excludeLabels: { mode: "none" },
    skipParentIssues: false,
    skipBlockedIssues: false,
    skipIssuesWithOpenPr: false,
    excludeIssueTypes: { mode: "none" },
  },
  pipelines: {
    ci: CI_PIPELINE,
  },
};

const PROMPT_PIPELINE_CONFIG: HopperConfig = {
  ...COMMAND_ONLY_CONFIG,
  defaultPipeline: "work",
  pipelines: {
    work: WORK_PIPELINE,
  },
};

const makeIssueContext = (number: number): GitHubIssueContext => ({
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
    body: "Body",
    comments: [],
  },
  parent: null,
});

const createFakeSpinnerFactory = () => {
  const events: string[] = [];

  const factory: RunProgressSpinnerFactory = (
    initialText?: string
  ): RunProgressSpinner => {
    events.push(`create:${initialText ?? ""}`);

    return {
      start: (text) => {
        events.push(`start:${text ?? initialText ?? ""}`);
      },
      stop: () => {
        events.push("stop");
      },
      update: (text) => {
        events.push(`update:${text}`);
      },
    };
  };

  return { factory, events };
};

describe("shared orchestration helpers", () => {
  it("resolves interrupted exit codes for SIGINT, SIGTERM, and null", () => {
    expect(resolveInterruptedExitCode("SIGINT")).toBe(130);
    expect(resolveInterruptedExitCode("SIGTERM")).toBe(143);
    expect(resolveInterruptedExitCode(null)).toBe(130);
  });

  it("identifies PromptCancelledError instances", () => {
    const cancelled = new Error("User cancelled");
    cancelled.name = "PromptCancelledError";

    expect(isPromptCancelledError(cancelled)).toBe(true);
    expect(isPromptCancelledError(new Error("other"))).toBe(false);
  });

  it("normalizes spinner factories and runs withTtySpinner only when enabled", async () => {
    expect(normalizeSpinnerFactory(undefined)).toBeUndefined();

    const { factory, events } = createFakeSpinnerFactory();
    const normalized = normalizeSpinnerFactory(factory);

    const disabledResult = await withTtySpinner(
      false,
      normalized,
      "Working...",
      async () => await Promise.resolve("a")
    );

    expect(disabledResult).toBe("a");
    expect(events).toEqual([]);

    const enabledResult = await withTtySpinner(
      true,
      normalized,
      "Working...",
      async () => await Promise.resolve("b")
    );

    expect(enabledResult).toBe("b");
    expect(events).toEqual(["create:Working...", "start:Working...", "stop"]);
  });
});

describe("runProjectPreflight", () => {
  it("loads config, selects pipeline, snapshots prompt files immutably, and detects origin repo", async () => {
    const projectRoot = createTempProject(PROMPT_PIPELINE_CONFIG, {
      "prompts/plan.md": "Plan #{{issue.number}}",
    });

    const fake = createFakeRunHost({
      cwd: projectRoot,
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
      },
    });

    const result = await runProjectPreflight({
      host: fake.host,
      commandLabel: "hopper flow",
    });

    expect(result.ok).toBe(true);
    expect(fake.stderrLines).toEqual([]);

    if (result.ok) {
      expect(result.selectedPipelineName).toBe("work");
      expect(result.originRepo).toEqual({ owner: "acme", repo: "hopper" });
      expect(result.promptSnapshot.get("prompts/plan.md")).toBe(
        "Plan #{{issue.number}}"
      );
      expect(Object.isFrozen(result.promptSnapshot)).toBe(true);
    }
  });

  it("parameterizes missing origin repo error by commandLabel", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);

    const fake = createFakeRunHost({
      cwd: projectRoot,
      github: {
        detectOriginRepo: async () => await Promise.resolve(null),
      },
    });

    const result = await runProjectPreflight({
      host: fake.host,
      commandLabel: "hopper flow",
    });

    expect(result).toEqual({ ok: false });
    expect(fake.stderrLines.join("\n")).toContain(
      "Run `hopper flow` inside a git"
    );
  });
});

describe("runAgyReadinessCheck", () => {
  it("skips spinner and succeeds for command-only pipelines", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);
    const { factory, events } = createFakeSpinnerFactory();

    const fake = createFakeRunHost({
      cwd: projectRoot,
      tty: {
        stdoutIsTTY: true,
        spinner: factory,
      },
    });

    using signals = createRunSignalScope(fake.host.signals);

    const result = await runAgyReadinessCheck({
      host: fake.host,
      signals,
      selectedPipelineName: "ci",
      selectedPipeline: CI_PIPELINE,
      location: {
        projectRoot,
        configPath: path.join(projectRoot, "hopper.json"),
      },
    });

    expect(result).toEqual({ ok: true });
    expect(events).toEqual([]);
    expect(fake.stderrLines).toEqual([]);
  });

  it("maps interrupted agy preflight to 130/143 without stderr output", async () => {
    const projectRoot = createTempProject(PROMPT_PIPELINE_CONFIG);
    let emitSigterm: (() => void) | null = null;

    const fakeAgy = createFakeAgyReadiness({
      discoverModels: () => {
        emitSigterm?.();

        return { ok: false, interrupted: true };
      },
    });

    const fake = createFakeRunHost({
      cwd: projectRoot,
      agy: {
        readiness: fakeAgy.readiness,
      },
    });

    emitSigterm = () => {
      fake.emitSignal("SIGTERM");
    };

    using signals = createRunSignalScope(fake.host.signals);

    const result = await runAgyReadinessCheck({
      host: fake.host,
      signals,
      selectedPipelineName: "work",
      selectedPipeline: WORK_PIPELINE,
      location: {
        projectRoot,
        configPath: path.join(projectRoot, "hopper.json"),
      },
    });

    expect(result).toEqual({ ok: false, exitCode: 143 });
    expect(fake.stderrLines).toEqual([]);
  });

  it("formats HopperConfigValidationFailure to stderr and exits 1", async () => {
    const projectRoot = createTempProject(PROMPT_PIPELINE_CONFIG);

    const fakeAgy = createFakeAgyReadiness({
      discoverModels: {
        ok: false,
        interrupted: false,
        failure: {
          kind: "cli-missing",
          message: "`agy` CLI is not installed or not found on PATH.",
          installHint: "Install agy",
        },
      },
    });

    const fake = createFakeRunHost({
      cwd: projectRoot,
      agy: {
        readiness: fakeAgy.readiness,
      },
    });

    using signals = createRunSignalScope(fake.host.signals);

    const result = await runAgyReadinessCheck({
      host: fake.host,
      signals,
      selectedPipelineName: "work",
      selectedPipeline: WORK_PIPELINE,
      location: {
        projectRoot,
        configPath: path.join(projectRoot, "hopper.json"),
      },
    });

    expect(result).toEqual({ ok: false, exitCode: 1 });
    expect(fake.stderrLines.join("\n")).toContain("agy");
  });
});

describe("createRunExecutionSession", () => {
  it("persists multiple flow-triggered Runs, tracks persistedRunCount, and does not close a borrowed RunStore", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);

    const borrowedStore = createRunStore({
      dbPath: path.join(projectRoot, "runs.db"),
    });

    let closeCalls = 0;
    const originalClose = borrowedStore.close.bind(borrowedStore);

    const wrappedStore: RunStore = {
      ...borrowedStore,
      close: () => {
        closeCalls += 1;
        originalClose();
      },
      [Symbol.dispose]: () => {
        closeCalls += 1;
        originalClose();
      },
    };

    const fake = createFakeRunHost({
      cwd: projectRoot,
      store: { kind: "borrowed", store: wrappedStore },
      shell: {
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 0,
            signal: null,
            stdout: "ok",
            stderr: "",
          }),
      },
    });

    using signals = createRunSignalScope(fake.host.signals);

    try {
      const session = await createRunExecutionSession({
        host: fake.host,
        signals,
        originRepo: { owner: "acme", repo: "hopper" },
        workspace: { mode: "in-place" },
        projectRoot,
        selectedPipelineName: "ci",
        selectedPipeline: CI_PIPELINE,
        promptSnapshot: new Map(),
        auth: { kind: "gh-cli" },
        trigger: "flow",
        flowId: "flow-20260509-070809-a1b2c3",
      });

      const first = await session.runIssue({
        issueContext: makeIssueContext(1),
        progressMode: { kind: "flow", index: 1, total: 2 },
      });

      const second = await session.runIssue({
        issueContext: makeIssueContext(2),
        progressMode: { kind: "flow", index: 2, total: 2 },
      });

      expect(first.pipelineResult.ok).toBe(true);
      expect(second.pipelineResult.ok).toBe(true);
      expect(first.runId).not.toBeNull();
      expect(second.runId).not.toBeNull();
      expect(session.isRunStoreDegraded()).toBe(false);
      expect(session.persistedRunCount).toBe(2);
      expect(fake.stderrLines).toEqual([]);

      session.close();
      expect(closeCalls).toBe(0);

      const saved = borrowedStore.listRuns();
      expect(saved).toHaveLength(2);
      expect(saved.every((run) => run.trigger === "flow")).toBe(true);
      expect(
        saved.every((run) => run.flowId === "flow-20260509-070809-a1b2c3")
      ).toBe(true);
    } finally {
      originalClose();
    }
  });

  it("closes an owned RunStore when disposed", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);

    const backingStore = createRunStore({
      dbPath: path.join(projectRoot, "runs.db"),
    });

    let closeCalls = 0;
    const originalClose = backingStore.close.bind(backingStore);

    const ownedMock: RunStore = {
      ...backingStore,
      close: () => {
        closeCalls += 1;
        originalClose();
      },
      [Symbol.dispose]: () => {
        closeCalls += 1;
        originalClose();
      },
    };

    const fake = createFakeRunHost({
      cwd: projectRoot,
      store: { kind: "owned", open: () => ownedMock },
    });

    using signals = createRunSignalScope(fake.host.signals);

    {
      using session = await createRunExecutionSession({
        host: fake.host,
        signals,
        originRepo: { owner: "acme", repo: "hopper" },
        workspace: { mode: "in-place" },
        projectRoot,
        selectedPipelineName: "ci",
        selectedPipeline: CI_PIPELINE,
        promptSnapshot: new Map(),
        auth: { kind: "gh-cli" },
        trigger: "issue",
      });

      expect(session.isRunStoreDegraded()).toBe(false);
    }

    expect(closeCalls).toBe(1);
  });

  it("latches degradation once when opening an owned RunStore throws RunStoreError", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);

    const fake = createFakeRunHost({
      cwd: projectRoot,
      store: {
        kind: "owned",
        open: () => {
          throw new RunStoreError(
            "/tmp/runs.db",
            "corrupt-database",
            "Database is corrupt"
          );
        },
      },
      shell: {
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 0,
            signal: null,
            stdout: "ok",
            stderr: "",
          }),
      },
    });

    using signals = createRunSignalScope(fake.host.signals);

    using session = await createRunExecutionSession({
      host: fake.host,
      signals,
      originRepo: { owner: "acme", repo: "hopper" },
      workspace: { mode: "in-place" },
      projectRoot,
      selectedPipelineName: "ci",
      selectedPipeline: CI_PIPELINE,
      promptSnapshot: new Map(),
      auth: { kind: "gh-cli" },
      trigger: "flow",
      flowId: "flow-20260509-070809-a1b2c3",
    });

    expect(session.isRunStoreDegraded()).toBe(true);
    expect(fake.stderrLines).toHaveLength(1);
    expect(fake.stderrLines[0]).toContain(
      "Run Store persistence disabled for this Flow (corrupt-database):"
    );

    const first = await session.runIssue({
      issueContext: makeIssueContext(1),
      progressMode: { kind: "flow", index: 1, total: 2 },
    });

    const second = await session.runIssue({
      issueContext: makeIssueContext(2),
      progressMode: { kind: "flow", index: 2, total: 2 },
    });

    expect(first.runId).toBeNull();
    expect(first.isDegraded).toBe(true);
    expect(second.runId).toBeNull();
    expect(second.isDegraded).toBe(true);
    expect(session.persistedRunCount).toBe(0);
    expect(fake.stderrLines).toHaveLength(1);
  });

  it("latches degradation once across subsequent Runs when createRun or mid-Run writes fail", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);

    const backingStore = createRunStore({
      dbPath: path.join(projectRoot, "runs.db"),
    });

    let createRunCalls = 0;

    const failingMidRunStore: RunStore = {
      ...backingStore,
      createRun: (input) => {
        createRunCalls += 1;

        return backingStore.createRun(input);
      },
      upsertRunStep: () => {
        throw new RunStoreError("/tmp/runs.db", "io-error", "Disk full");
      },
    };

    const fake = createFakeRunHost({
      cwd: projectRoot,
      store: { kind: "borrowed", store: failingMidRunStore },
      shell: {
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 0,
            signal: null,
            stdout: "ok",
            stderr: "",
          }),
      },
    });

    using signals = createRunSignalScope(fake.host.signals);

    try {
      using session = await createRunExecutionSession({
        host: fake.host,
        signals,
        originRepo: { owner: "acme", repo: "hopper" },
        workspace: { mode: "in-place" },
        projectRoot,
        selectedPipelineName: "ci",
        selectedPipeline: CI_PIPELINE,
        promptSnapshot: new Map(),
        auth: { kind: "gh-cli" },
        trigger: "flow",
        flowId: "flow-20260509-070809-a1b2c3",
      });

      const first = await session.runIssue({
        issueContext: makeIssueContext(1),
        progressMode: { kind: "flow", index: 1, total: 2 },
      });

      const second = await session.runIssue({
        issueContext: makeIssueContext(2),
        progressMode: { kind: "flow", index: 2, total: 2 },
      });

      expect(first.runId).not.toBeNull();
      expect(first.isDegraded).toBe(true);
      expect(second.runId).toBeNull();
      expect(second.isDegraded).toBe(true);
      expect(createRunCalls).toBe(1);
      expect(session.isRunStoreDegraded()).toBe(true);
      expect(fake.stderrLines).toHaveLength(1);
      expect(fake.stderrLines[0]).toContain(
        "Run Store persistence disabled for this Flow (io-error):"
      );
    } finally {
      backingStore.close();
    }
  });

  it("latches degradation once when createRun fails on the first Run without calling createRun again", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);

    const backingStore = createRunStore({
      dbPath: path.join(projectRoot, "runs.db"),
    });

    let createRunCalls = 0;

    const failingCreateStore: RunStore = {
      ...backingStore,
      createRun: () => {
        createRunCalls += 1;

        throw new RunStoreError(
          "/tmp/runs.db",
          "corrupt-database",
          "Corrupt DB"
        );
      },
    };

    const fake = createFakeRunHost({
      cwd: projectRoot,
      store: { kind: "borrowed", store: failingCreateStore },
      shell: {
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 0,
            signal: null,
            stdout: "ok",
            stderr: "",
          }),
      },
    });

    using signals = createRunSignalScope(fake.host.signals);

    try {
      using session = await createRunExecutionSession({
        host: fake.host,
        signals,
        originRepo: { owner: "acme", repo: "hopper" },
        workspace: { mode: "in-place" },
        projectRoot,
        selectedPipelineName: "ci",
        selectedPipeline: CI_PIPELINE,
        promptSnapshot: new Map(),
        auth: { kind: "gh-cli" },
        trigger: "flow",
        flowId: "flow-20260509-070809-a1b2c3",
      });

      const first = await session.runIssue({
        issueContext: makeIssueContext(1),
        progressMode: { kind: "flow", index: 1, total: 2 },
      });

      const second = await session.runIssue({
        issueContext: makeIssueContext(2),
        progressMode: { kind: "flow", index: 2, total: 2 },
      });

      expect(first.runId).toBeNull();
      expect(first.isDegraded).toBe(true);
      expect(second.runId).toBeNull();
      expect(second.isDegraded).toBe(true);
      expect(createRunCalls).toBe(1);
      expect(session.persistedRunCount).toBe(0);
      expect(session.isRunStoreDegraded()).toBe(true);
      expect(fake.stderrLines).toHaveLength(1);
      expect(fake.stderrLines[0]).toContain(
        "Run Store persistence disabled for this Flow (corrupt-database):"
      );
    } finally {
      backingStore.close();
    }
  });

  it("reports identical Run duration in the returned result, persisted Run Store row, and printed completion footer", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);
    using store = createRunStore({ dbPath: path.join(projectRoot, "runs.db") });

    // Advance by 1.5s on each clock tick so any duplicate timing measurement would diverge.
    let tickMs = Date.parse("2026-12-27T10:00:00.000Z");

    const now = (): Date => {
      const current = new Date(tickMs);
      tickMs += 1500;

      return current;
    };

    const fake = createFakeRunHost({
      cwd: projectRoot,
      clock: { now },
      store: { kind: "borrowed", store },
      shell: {
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 0,
            signal: null,
            stdout: "ok",
            stderr: "",
          }),
      },
    });

    using signals = createRunSignalScope(fake.host.signals);

    using session = await createRunExecutionSession({
      host: fake.host,
      signals,
      originRepo: { owner: "acme", repo: "hopper" },
      workspace: { mode: "in-place" },
      projectRoot,
      selectedPipelineName: "ci",
      selectedPipeline: CI_PIPELINE,
      promptSnapshot: new Map(),
      auth: { kind: "gh-cli" },
      trigger: "issue",
    });

    const outcome = await session.runIssue({
      issueContext: makeIssueContext(7),
    });

    expect(outcome.runId).not.toBeNull();
    const persisted = store.getRun(outcome.runId ?? "");

    expect(persisted?.durationMs).toBe(outcome.durationMs);
    expect(outcome.durationMs).toBeGreaterThan(0);

    const durationLine = fake.stdoutLines.find((line) =>
      line.startsWith("Duration: ")
    );

    expect(durationLine).toBe(
      `Duration: ${(outcome.durationMs / 1000).toFixed(1)}s`
    );
  });

  it("finalizes the Run as failed with redacted unexpected-error and rethrows when runPipeline throws unexpectedly", async () => {
    const projectRoot = createTempProject(PROMPT_PIPELINE_CONFIG, {
      "prompts/plan.md": "Plan #{{issue.number}}",
    });

    using store = createRunStore({ dbPath: path.join(projectRoot, "runs.db") });
    const { factory, events } = createFakeSpinnerFactory();

    const originalError = new Error(
      "unexpected crash with super-secret-token-value"
    );

    const fake = createFakeRunHost({
      cwd: projectRoot,
      tty: {
        stdoutIsTTY: true,
        spinner: factory,
      },
      store: { kind: "borrowed", store },
      agy: {
        transport: {
          promptTurn: async () => await Promise.reject(originalError),
          summarizeTurn: async () => await Promise.reject(new Error("unused")),
        },
      },
    });

    using signals = createRunSignalScope(fake.host.signals);

    using session = await createRunExecutionSession({
      host: fake.host,
      signals,
      originRepo: { owner: "acme", repo: "hopper" },
      workspace: { mode: "in-place" },
      projectRoot,
      selectedPipelineName: "work",
      selectedPipeline: WORK_PIPELINE,
      promptSnapshot: new Map([["prompts/plan.md", "Plan #{{issue.number}}"]]),
      auth: {
        kind: "token",
        token: "super-secret-token-value",
        source: "hopper-env",
      },
      trigger: "issue",
    });

    let caught: Error | null = null;

    try {
      await session.runIssue({
        issueContext: makeIssueContext(40),
      });
    } catch (error) {
      caught = error instanceof Error ? error : new Error(String(error));
    }

    expect(caught).toBe(originalError);
    expect(caught instanceof SuppressedError).toBe(false);

    const saved = store.listRuns();
    expect(saved).toHaveLength(1);
    const persisted = store.getRun(saved[0]?.id ?? "");
    expect(persisted?.status).toBe("failed");
    expect(persisted?.failure).toEqual({
      kind: "unexpected-error",
      stepName: "plan",
      message: "unexpected crash with [REDACTED]",
    });
    expect(persisted?.steps).toHaveLength(1);
    expect(persisted?.steps[0]?.status).toBe("failed");

    if (persisted?.steps[0]?.detail.stepType === "prompt") {
      expect(persisted.steps[0].detail.activeExecutionMs).not.toBeNull();
    }

    // Active spinner stopped and no completion footer printed
    expect(events.at(-1)).toBe("stop");
    expect(fake.stdoutLines.some((line) => line.startsWith("Duration: "))).toBe(
      false
    );
  });

  it("finalizes the Run as interrupted when runPipeline throws after the Run abort signal has fired", async () => {
    const projectRoot = createTempProject(PROMPT_PIPELINE_CONFIG, {
      "prompts/plan.md": "Plan #{{issue.number}}",
    });

    using store = createRunStore({ dbPath: path.join(projectRoot, "runs.db") });
    const originalError = new Error("late error after SIGINT");
    let emitSigint: (() => void) | null = null;

    const fake = createFakeRunHost({
      cwd: projectRoot,
      store: { kind: "borrowed", store },
      agy: {
        transport: {
          promptTurn: async () => {
            emitSigint?.();

            return await Promise.reject(originalError);
          },
          summarizeTurn: async () => await Promise.reject(new Error("unused")),
        },
      },
    });

    emitSigint = () => {
      fake.emitSignal("SIGINT");
    };

    using signals = createRunSignalScope(fake.host.signals);

    using session = await createRunExecutionSession({
      host: fake.host,
      signals,
      originRepo: { owner: "acme", repo: "hopper" },
      workspace: { mode: "in-place" },
      projectRoot,
      selectedPipelineName: "work",
      selectedPipeline: WORK_PIPELINE,
      promptSnapshot: new Map([["prompts/plan.md", "Plan #{{issue.number}}"]]),
      auth: { kind: "gh-cli" },
      trigger: "issue",
    });

    let caught: Error | null = null;

    try {
      await session.runIssue({
        issueContext: makeIssueContext(41),
      });
    } catch (error) {
      caught = error instanceof Error ? error : new Error(String(error));
    }

    expect(caught).toBe(originalError);

    const saved = store.listRuns();
    expect(saved).toHaveLength(1);
    const persisted = store.getRun(saved[0]?.id ?? "");
    expect(persisted?.status).toBe("interrupted");
    expect(persisted?.failure).toBeNull();
    expect(persisted?.steps).toHaveLength(1);
    expect(persisted?.steps[0]?.status).toBe("interrupted");

    if (persisted?.steps[0]?.detail.stepType === "prompt") {
      expect(persisted.steps[0].detail.activeExecutionMs).not.toBeNull();
    }
  });
});

describe("createRunSignalScope", () => {
  it("aborts signal on first SIGINT, escalates forceKillSignal on second SIGINT, and maps to 130", () => {
    const emitter = createFakeSignalTarget();
    using scope = createRunSignalScope({ target: emitter });

    expect(scope.terminationSignal).toBeNull();
    expect(scope.isAborted).toBe(false);
    expect(scope.signal.aborted).toBe(false);
    expect(scope.forceKillSignal.aborted).toBe(false);

    emitter.emit("SIGINT");

    expect(scope.terminationSignal).toBe("SIGINT");
    expect(scope.isAborted).toBe(true);
    expect(scope.signal.aborted).toBe(true);
    expect(scope.forceKillSignal.aborted).toBe(false);
    expect(scope.interruptedExitCode()).toBe(EXIT_CANCELLED);

    emitter.emit("SIGINT");

    expect(scope.terminationSignal).toBe("SIGINT");
    expect(scope.forceKillSignal.aborted).toBe(true);
    expect(scope.interruptedExitCode()).toBe(EXIT_CANCELLED);
  });

  it("maps SIGTERM to 143 and does not abort forceKillSignal on repeated SIGTERM", () => {
    const emitter = createFakeSignalTarget();
    using scope = createRunSignalScope({ target: emitter });

    emitter.emit("SIGTERM");

    expect(scope.terminationSignal).toBe("SIGTERM");
    expect(scope.isAborted).toBe(true);
    expect(scope.forceKillSignal.aborted).toBe(false);
    expect(scope.interruptedExitCode()).toBe(EXIT_TERMINATED);

    emitter.emit("SIGTERM");

    expect(scope.terminationSignal).toBe("SIGTERM");
    expect(scope.forceKillSignal.aborted).toBe(false);
  });

  it("absorbs a single echoed OS SIGINT within the raw Ctrl-C window after triggerSigint and still escalates on a genuine second SIGINT", () => {
    const emitter = createFakeSignalTarget();

    using scope = createRunSignalScope({
      target: emitter,
      rawCtrlCEchoWindowMs: 100,
    });

    scope.triggerSigint();
    expect(scope.isAborted).toBe(true);
    expect(scope.forceKillSignal.aborted).toBe(false);
    expect(scope.interruptedExitCode()).toBe(EXIT_CANCELLED);

    // Immediate OS echo from the same Ctrl+C keypress is absorbed once.
    emitter.emit("SIGINT");
    expect(scope.forceKillSignal.aborted).toBe(false);

    // A genuine second Ctrl+C still escalates to forceKillSignal.
    emitter.emit("SIGINT");
    expect(scope.forceKillSignal.aborted).toBe(true);
  });

  it("combines an external AbortSignal via AbortSignal.any and resolves external abort to 130", () => {
    const emitter = createFakeSignalTarget();
    const externalController = new AbortController();

    using scope = createRunSignalScope({
      target: emitter,
      externalSignal: externalController.signal,
    });

    expect(scope.isAborted).toBe(false);

    externalController.abort("external");

    expect(scope.isAborted).toBe(true);
    expect(scope.signal.aborted).toBe(true);
    expect(scope.terminationSignal).toBeNull();
    expect(scope.interruptedExitCode()).toBe(EXIT_CANCELLED);
  });

  it("removes SIGINT and SIGTERM listeners cleanly on using disposal and repeated dispose()", () => {
    const emitter = createFakeSignalTarget();

    {
      using scope = createRunSignalScope({ target: emitter });
      expect(emitter.listenerCount("SIGINT")).toBe(1);
      expect(emitter.listenerCount("SIGTERM")).toBe(1);
      expect(scope.isAborted).toBe(false);
    }

    expect(emitter.listenerCount("SIGINT")).toBe(0);
    expect(emitter.listenerCount("SIGTERM")).toBe(0);

    const manualScope = createRunSignalScope({ target: emitter });
    expect(emitter.listenerCount("SIGINT")).toBe(1);
    manualScope.dispose();
    manualScope.dispose();
    expect(emitter.listenerCount("SIGINT")).toBe(0);
    expect(emitter.listenerCount("SIGTERM")).toBe(0);
  });
});

describe("runInteractiveConfirmationGate", () => {
  it("bypasses confirmation on --yes without printing a warning when yesWarningLine is omitted", async () => {
    const emitter = createFakeSignalTarget();
    using signals = createRunSignalScope({ target: emitter });
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    let confirmCalls = 0;

    const outcome = await runInteractiveConfirmationGate({
      tty: {
        stdinIsTTY: true,
        stdout: (line) => {
          stdoutLines.push(line);
        },
        stderr: (line) => {
          stderrLines.push(line);
        },
        prompt: {
          confirm: async () => {
            confirmCalls += 1;

            return await Promise.resolve(false);
          },
        },
      },
      signals,
      yes: true,
      previewLines: ["Preview line"],
      promptMessage: "Start Flow?",
      nonInteractiveMessage: "Cannot prompt.",
    });

    expect(outcome).toEqual({ status: "proceed" });
    expect(confirmCalls).toBe(0);
    expect(stdoutLines).toEqual([]);
    expect(stderrLines).toEqual([]);
  });

  it("prints yesWarningLine to stderr and proceeds on --yes", async () => {
    const emitter = createFakeSignalTarget();
    using signals = createRunSignalScope({ target: emitter });
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];

    const outcome = await runInteractiveConfirmationGate({
      tty: {
        stdinIsTTY: false,
        stdout: (line) => {
          stdoutLines.push(line);
        },
        stderr: (line) => {
          stderrLines.push(line);
        },
      },
      signals,
      yes: true,
      previewLines: ["Preview line"],
      promptMessage: "Proceed anyway?",
      nonInteractiveMessage: "Cannot prompt.",
      yesWarningLine: "Warning: Proceeding anyway (--yes) for Issue #42",
    });

    expect(outcome).toEqual({ status: "proceed" });
    expect(stdoutLines).toEqual([]);
    expect(stderrLines).toEqual([
      "Warning: Proceeding anyway (--yes) for Issue #42",
    ]);
  });

  it("prints previewLines and nonInteractiveMessage to stderr and returns EXIT_FAILURE when non-TTY or missing prompt", async () => {
    const emitter = createFakeSignalTarget();
    using signals = createRunSignalScope({ target: emitter });
    const stderrNonTty: string[] = [];

    const nonTtyOutcome = await runInteractiveConfirmationGate({
      tty: {
        stdinIsTTY: false,
        stdout: () => {},
        stderr: (line) => {
          stderrNonTty.push(line);
        },
        prompt: {
          confirm: async () => await Promise.resolve(true),
        },
      },
      signals,
      yes: false,
      previewLines: ["Line 1", "Line 2"],
      promptMessage: "Proceed anyway?",
      nonInteractiveMessage: "Cannot prompt in non-interactive mode.",
    });

    expect(nonTtyOutcome).toEqual({ status: "exit", exitCode: EXIT_FAILURE });
    expect(stderrNonTty).toEqual([
      "Line 1",
      "Line 2",
      "Cannot prompt in non-interactive mode.",
    ]);

    const stderrMissingPrompt: string[] = [];

    const missingPromptOutcome = await runInteractiveConfirmationGate({
      tty: {
        stdinIsTTY: true,
        stdout: () => {},
        stderr: (line) => {
          stderrMissingPrompt.push(line);
        },
      },
      signals,
      yes: false,
      previewLines: ["Line A"],
      promptMessage: "Start Flow?",
      nonInteractiveMessage: "No prompt driver.",
    });

    expect(missingPromptOutcome).toEqual({
      status: "exit",
      exitCode: EXIT_FAILURE,
    });
    expect(stderrMissingPrompt).toEqual(["Line A", "No prompt driver."]);
  });

  it("prompts with default: false and returns proceed when confirmed", async () => {
    const emitter = createFakeSignalTarget();
    using signals = createRunSignalScope({ target: emitter });
    const stderrLines: string[] = [];
    const calls: { message: string; options?: { default?: boolean } }[] = [];

    const outcome = await runInteractiveConfirmationGate({
      tty: {
        stdinIsTTY: true,
        stdout: () => {},
        stderr: (line) => {
          stderrLines.push(line);
        },
        prompt: {
          confirm: async (message, options) => {
            calls.push({ message, options });

            return await Promise.resolve(true);
          },
        },
      },
      signals,
      yes: false,
      previewLines: ["Issue #9: Closed issue [CLOSED]"],
      promptMessage: "Proceed anyway?",
      nonInteractiveMessage: "Cannot prompt.",
    });

    expect(outcome).toEqual({ status: "proceed" });
    expect(stderrLines).toEqual(["Issue #9: Closed issue [CLOSED]"]);
    expect(calls).toEqual([
      { message: "Proceed anyway?", options: { default: false } },
    ]);
  });

  it("exits with 0 on decline, writing optional declinedMessage to stdout only when provided", async () => {
    const emitter = createFakeSignalTarget();
    using signals = createRunSignalScope({ target: emitter });

    const stdoutWithoutMsg: string[] = [];

    const outcomeWithoutMsg = await runInteractiveConfirmationGate({
      tty: {
        stdinIsTTY: true,
        stdout: (line) => {
          stdoutWithoutMsg.push(line);
        },
        stderr: () => {},
        prompt: {
          confirm: async () => await Promise.resolve(false),
        },
      },
      signals,
      yes: false,
      previewLines: ["Warning preview"],
      promptMessage: "Proceed anyway?",
      nonInteractiveMessage: "Cannot prompt.",
    });

    expect(outcomeWithoutMsg).toEqual({ status: "exit", exitCode: EXIT_OK });
    expect(stdoutWithoutMsg).toEqual([]);

    const stdoutWithMsg: string[] = [];

    const outcomeWithMsg = await runInteractiveConfirmationGate({
      tty: {
        stdinIsTTY: true,
        stdout: (line) => {
          stdoutWithMsg.push(line);
        },
        stderr: () => {},
        prompt: {
          confirm: async () => await Promise.resolve(false),
        },
      },
      signals,
      yes: false,
      previewLines: ["Flow preview"],
      promptMessage: "Start Flow?",
      nonInteractiveMessage: "Cannot prompt.",
      declinedMessage: "Flow cancelled.",
    });

    expect(outcomeWithMsg).toEqual({ status: "exit", exitCode: EXIT_OK });
    expect(stdoutWithMsg).toEqual(["Flow cancelled."]);
  });

  it("maps PromptCancelledError and active signal aborts to the interrupted exit code", async () => {
    // 1. PromptCancelledError -> 130
    const emitter1 = createFakeSignalTarget();
    using signals1 = createRunSignalScope({ target: emitter1 });

    const cancelledOutcome = await runInteractiveConfirmationGate({
      tty: {
        stdinIsTTY: true,
        stdout: () => {},
        stderr: () => {},
        prompt: {
          confirm: async () => {
            const error = new Error("User cancelled");
            error.name = "PromptCancelledError";

            return await Promise.reject(error);
          },
        },
      },
      signals: signals1,
      yes: false,
      previewLines: [],
      promptMessage: "Start Flow?",
      nonInteractiveMessage: "Cannot prompt.",
    });

    expect(cancelledOutcome).toEqual({
      status: "exit",
      exitCode: EXIT_CANCELLED,
    });

    // 2. SIGTERM during prompt resolution -> 143
    const emitter2 = createFakeSignalTarget();
    using signals2 = createRunSignalScope({ target: emitter2 });

    const sigtermOutcome = await runInteractiveConfirmationGate({
      tty: {
        stdinIsTTY: true,
        stdout: () => {},
        stderr: () => {},
        prompt: {
          confirm: async () => {
            emitter2.emit("SIGTERM");

            return await Promise.resolve(false);
          },
        },
      },
      signals: signals2,
      yes: false,
      previewLines: [],
      promptMessage: "Start Flow?",
      nonInteractiveMessage: "Cannot prompt.",
      declinedMessage: "Flow cancelled.",
    });

    expect(sigtermOutcome).toEqual({
      status: "exit",
      exitCode: EXIT_TERMINATED,
    });

    // 3. Pre-aborted signal returns immediately without invoking prompt
    const emitter3 = createFakeSignalTarget();
    using signals3 = createRunSignalScope({ target: emitter3 });
    emitter3.emit("SIGTERM");
    let promptCalled = false;

    const preAbortedOutcome = await runInteractiveConfirmationGate({
      tty: {
        stdinIsTTY: true,
        stdout: () => {},
        stderr: () => {},
        prompt: {
          confirm: async () => {
            promptCalled = true;

            return await Promise.resolve(true);
          },
        },
      },
      signals: signals3,
      yes: false,
      previewLines: ["Preview"],
      promptMessage: "Start Flow?",
      nonInteractiveMessage: "Cannot prompt.",
    });

    expect(preAbortedOutcome).toEqual({
      status: "exit",
      exitCode: EXIT_TERMINATED,
    });
    expect(promptCalled).toBe(false);
  });

  it("rethrows unexpected prompt errors when the signal is not aborted", async () => {
    const emitter = createFakeSignalTarget();
    using signals = createRunSignalScope({ target: emitter });

    let caughtError: unknown;

    try {
      await runInteractiveConfirmationGate({
        tty: {
          stdinIsTTY: true,
          stdout: () => {},
          stderr: () => {},
          prompt: {
            confirm: async () =>
              await Promise.reject(new Error("Unexpected terminal failure")),
          },
        },
        signals,
        yes: false,
        previewLines: [],
        promptMessage: "Start Flow?",
        nonInteractiveMessage: "Cannot prompt.",
      });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(Error);
    expect(caughtError instanceof Error ? caughtError.message : "").toBe(
      "Unexpected terminal failure"
    );
  });
});

describe("createRunExitCodeHandoff", () => {
  it("isolates latched interrupted exit codes per instance and supports record, consume, and reset", () => {
    const first = createRunExitCodeHandoff();
    const second = createRunExitCodeHandoff();

    expect(first.consume()).toBeNull();

    first.record(EXIT_OK);
    expect(first.consume()).toBeNull();

    first.record(EXIT_FAILURE);
    expect(first.consume()).toBeNull();

    first.record(EXIT_CANCELLED);
    expect(second.consume()).toBeNull();
    expect(first.consume()).toBe(EXIT_CANCELLED);
    expect(first.consume()).toBeNull();

    first.record(EXIT_TERMINATED);
    first.reset();
    expect(first.consume()).toBeNull();
  });

  it("applies command exit codes via injectable exit and setExitCode handlers", () => {
    const exitCalls: number[] = [];
    const setExitCodeCalls: number[] = [];

    const handoff = createRunExitCodeHandoff({
      exit: (code) => {
        exitCalls.push(code);
      },
      setExitCode: (code) => {
        setExitCodeCalls.push(code);
      },
    });

    // Exit 0 is a no-op.
    handoff.applyCommandExitCode(EXIT_OK);
    expect(exitCalls).toEqual([]);
    expect(setExitCodeCalls).toEqual([]);
    expect(handoff.consume()).toBeNull();

    // Exit 1 sets exitCode without latching interrupted code.
    handoff.applyCommandExitCode(EXIT_FAILURE);
    expect(exitCalls).toEqual([]);
    expect(setExitCodeCalls).toEqual([EXIT_FAILURE]);
    expect(handoff.consume()).toBeNull();

    // Exit 130 latches and sets exitCode.
    handoff.applyCommandExitCode(EXIT_CANCELLED);
    expect(exitCalls).toEqual([]);
    expect(setExitCodeCalls).toEqual([EXIT_FAILURE, EXIT_CANCELLED]);
    expect(handoff.consume()).toBe(EXIT_CANCELLED);

    // Exit 143 latches and invokes exit(143).
    handoff.applyCommandExitCode(EXIT_TERMINATED);
    expect(exitCalls).toEqual([EXIT_TERMINATED]);
    expect(setExitCodeCalls).toEqual([EXIT_FAILURE, EXIT_CANCELLED]);
    expect(handoff.consume()).toBe(EXIT_TERMINATED);
  });
});
