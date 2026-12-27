import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import type { HopperConfig, Pipeline } from "./hopper-config-schema.ts";
import {
  createRunExecutionSession,
  isPromptCancelledError,
  normalizeSpinnerFactory,
  resolveInterruptedExitCode,
  runAgyReadinessCheck,
  runProjectPreflight,
  withTtySpinner,
} from "./run-orchestration.ts";
import type {
  RunProgressSpinner,
  RunProgressSpinnerFactory,
} from "./run-progress-view.ts";
import { createRunStore, RunStoreError } from "./run-store.ts";
import type { RunStore } from "./run-store.ts";
import { createFakeAgyReadiness } from "./testing/fake-agy-readiness.ts";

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
  flow: {
    includeLabels: { mode: "all" },
    excludeLabels: { mode: "none" },
    skipParentIssues: false,
    skipBlockedIssues: false,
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

    const stderrLines: string[] = [];

    const result = await runProjectPreflight({
      cwd: projectRoot,
      commandLabel: "hopper flow",
      detectOriginRepo: async () =>
        await Promise.resolve({ owner: "acme", repo: "hopper" }),
      stderr: (line) => {
        stderrLines.push(line);
      },
    });

    expect(result.ok).toBe(true);
    expect(stderrLines).toEqual([]);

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
    const stderrLines: string[] = [];

    const result = await runProjectPreflight({
      cwd: projectRoot,
      commandLabel: "hopper flow",
      detectOriginRepo: async () => await Promise.resolve(null),
      stderr: (line) => {
        stderrLines.push(line);
      },
    });

    expect(result).toEqual({ ok: false });
    expect(stderrLines.join("\n")).toContain("Run `hopper flow` inside a git");
  });
});

describe("runAgyReadinessCheck", () => {
  it("skips spinner and succeeds for command-only pipelines", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);
    const { factory, events } = createFakeSpinnerFactory();
    const stderrLines: string[] = [];
    const controller = new AbortController();

    const result = await runAgyReadinessCheck({
      selectedPipelineName: "ci",
      selectedPipeline: CI_PIPELINE,
      location: {
        projectRoot,
        configPath: path.join(projectRoot, "hopper.json"),
      },
      env: {},
      stdoutIsTTY: true,
      spinnerFactory: factory,
      stderr: (line) => {
        stderrLines.push(line);
      },
      signal: controller.signal,
      getTerminationSignal: () => null,
    });

    expect(result).toEqual({ ok: true });
    expect(events).toEqual([]);
    expect(stderrLines).toEqual([]);
  });

  it("maps interrupted agy preflight to 130/143 without stderr output", async () => {
    const projectRoot = createTempProject(PROMPT_PIPELINE_CONFIG);
    const stderrLines: string[] = [];
    const controller = new AbortController();

    const fakeAgy = createFakeAgyReadiness({
      discoverModels: () => {
        controller.abort();

        return { ok: false, interrupted: true };
      },
    });

    const result = await runAgyReadinessCheck({
      selectedPipelineName: "work",
      selectedPipeline: WORK_PIPELINE,
      location: {
        projectRoot,
        configPath: path.join(projectRoot, "hopper.json"),
      },
      agyReadiness: fakeAgy.readiness,
      env: {},
      stdoutIsTTY: false,
      stderr: (line) => {
        stderrLines.push(line);
      },
      signal: controller.signal,
      getTerminationSignal: () => "SIGTERM",
    });

    expect(result).toEqual({ ok: false, exitCode: 143 });
    expect(stderrLines).toEqual([]);
  });

  it("formats HopperConfigValidationFailure to stderr and exits 1", async () => {
    const projectRoot = createTempProject(PROMPT_PIPELINE_CONFIG);
    const stderrLines: string[] = [];
    const controller = new AbortController();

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

    const result = await runAgyReadinessCheck({
      selectedPipelineName: "work",
      selectedPipeline: WORK_PIPELINE,
      location: {
        projectRoot,
        configPath: path.join(projectRoot, "hopper.json"),
      },
      agyReadiness: fakeAgy.readiness,
      env: {},
      stdoutIsTTY: false,
      stderr: (line) => {
        stderrLines.push(line);
      },
      signal: controller.signal,
      getTerminationSignal: () => null,
    });

    expect(result).toEqual({ ok: false, exitCode: 1 });
    expect(stderrLines.join("\n")).toContain("agy");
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

    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    const controller = new AbortController();

    try {
      const session = await createRunExecutionSession({
        originRepo: { owner: "acme", repo: "hopper" },
        projectRoot,
        selectedPipelineName: "ci",
        selectedPipeline: CI_PIPELINE,
        promptSnapshot: new Map(),
        auth: { kind: "gh-cli" },
        trigger: "flow",
        flowId: "flow-20260509-070809-a1b2c3",
        env: {},
        stdout: (line) => {
          stdoutLines.push(line);
        },
        stderr: (line) => {
          stderrLines.push(line);
        },
        stdoutIsTTY: false,
        signal: controller.signal,
        forceKillSignal: controller.signal,
        runStore: wrappedStore,
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 0,
            signal: null,
            stdout: "ok",
            stderr: "",
          }),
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
      expect(stderrLines).toEqual([]);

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

    const controller = new AbortController();

    {
      using session = await createRunExecutionSession({
        originRepo: { owner: "acme", repo: "hopper" },
        projectRoot,
        selectedPipelineName: "ci",
        selectedPipeline: CI_PIPELINE,
        promptSnapshot: new Map(),
        auth: { kind: "gh-cli" },
        trigger: "issue",
        env: {},
        stdout: () => {},
        stderr: () => {},
        stdoutIsTTY: false,
        signal: controller.signal,
        forceKillSignal: controller.signal,
        openRunStore: () => ownedMock,
      });

      expect(session.isRunStoreDegraded()).toBe(false);
    }

    expect(closeCalls).toBe(1);
  });

  it("latches degradation once when opening an owned RunStore throws RunStoreError", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);
    const stderrLines: string[] = [];
    const controller = new AbortController();

    using session = await createRunExecutionSession({
      originRepo: { owner: "acme", repo: "hopper" },
      projectRoot,
      selectedPipelineName: "ci",
      selectedPipeline: CI_PIPELINE,
      promptSnapshot: new Map(),
      auth: { kind: "gh-cli" },
      trigger: "flow",
      flowId: "flow-20260509-070809-a1b2c3",
      env: {},
      stdout: () => {},
      stderr: (line) => {
        stderrLines.push(line);
      },
      stdoutIsTTY: false,
      signal: controller.signal,
      forceKillSignal: controller.signal,
      openRunStore: () => {
        throw new RunStoreError(
          "/tmp/runs.db",
          "corrupt-database",
          "Database is corrupt"
        );
      },
      runCommandProcess: async () =>
        await Promise.resolve({
          status: "exited",
          exitCode: 0,
          signal: null,
          stdout: "ok",
          stderr: "",
        }),
    });

    expect(session.isRunStoreDegraded()).toBe(true);
    expect(stderrLines).toHaveLength(1);
    expect(stderrLines[0]).toContain(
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
    expect(stderrLines).toHaveLength(1);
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

    const stderrLines: string[] = [];
    const controller = new AbortController();

    try {
      using session = await createRunExecutionSession({
        originRepo: { owner: "acme", repo: "hopper" },
        projectRoot,
        selectedPipelineName: "ci",
        selectedPipeline: CI_PIPELINE,
        promptSnapshot: new Map(),
        auth: { kind: "gh-cli" },
        trigger: "flow",
        flowId: "flow-20260509-070809-a1b2c3",
        env: {},
        stdout: () => {},
        stderr: (line) => {
          stderrLines.push(line);
        },
        stdoutIsTTY: false,
        signal: controller.signal,
        forceKillSignal: controller.signal,
        runStore: failingMidRunStore,
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 0,
            signal: null,
            stdout: "ok",
            stderr: "",
          }),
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
      expect(stderrLines).toHaveLength(1);
      expect(stderrLines[0]).toContain(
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

    const stderrLines: string[] = [];
    const controller = new AbortController();

    try {
      using session = await createRunExecutionSession({
        originRepo: { owner: "acme", repo: "hopper" },
        projectRoot,
        selectedPipelineName: "ci",
        selectedPipeline: CI_PIPELINE,
        promptSnapshot: new Map(),
        auth: { kind: "gh-cli" },
        trigger: "flow",
        flowId: "flow-20260509-070809-a1b2c3",
        env: {},
        stdout: () => {},
        stderr: (line) => {
          stderrLines.push(line);
        },
        stdoutIsTTY: false,
        signal: controller.signal,
        forceKillSignal: controller.signal,
        runStore: failingCreateStore,
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 0,
            signal: null,
            stdout: "ok",
            stderr: "",
          }),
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
      expect(stderrLines).toHaveLength(1);
      expect(stderrLines[0]).toContain(
        "Run Store persistence disabled for this Flow (corrupt-database):"
      );
    } finally {
      backingStore.close();
    }
  });

  it("reports identical Run duration in the returned result, persisted Run Store row, and printed completion footer", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);
    using store = createRunStore({ dbPath: path.join(projectRoot, "runs.db") });

    const stdoutLines: string[] = [];
    const controller = new AbortController();

    // Advance by 1.5s on each clock tick so any duplicate timing measurement would diverge.
    let tickMs = Date.parse("2026-12-27T10:00:00.000Z");

    const now = (): Date => {
      const current = new Date(tickMs);
      tickMs += 1500;

      return current;
    };

    using session = await createRunExecutionSession({
      originRepo: { owner: "acme", repo: "hopper" },
      projectRoot,
      selectedPipelineName: "ci",
      selectedPipeline: CI_PIPELINE,
      promptSnapshot: new Map(),
      auth: { kind: "gh-cli" },
      trigger: "issue",
      env: {},
      stdout: (line) => {
        stdoutLines.push(line);
      },
      stderr: () => {},
      stdoutIsTTY: false,
      now,
      signal: controller.signal,
      forceKillSignal: controller.signal,
      runStore: store,
      runCommandProcess: async () =>
        await Promise.resolve({
          status: "exited",
          exitCode: 0,
          signal: null,
          stdout: "ok",
          stderr: "",
        }),
    });

    const outcome = await session.runIssue({
      issueContext: makeIssueContext(7),
    });

    expect(outcome.runId).not.toBeNull();
    const persisted = store.getRun(outcome.runId ?? "");

    expect(persisted?.durationMs).toBe(outcome.durationMs);
    expect(outcome.durationMs).toBeGreaterThan(0);

    const durationLine = stdoutLines.find((line) =>
      line.startsWith("Duration: ")
    );

    expect(durationLine).toBe(
      `Duration: ${(outcome.durationMs / 1000).toFixed(1)}s`
    );
  });
});
