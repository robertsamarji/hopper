import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { CommandExecutionResult } from "./command-runner.ts";
import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import type { RunPipelineSuccess } from "./pipeline-runner.ts";
import { createSecretRedactor } from "./redaction.ts";
import {
  createNoopRunLifecycleObserver,
  createRunLifecycleSession,
} from "./run-lifecycle.ts";
import type {
  RunProgressSpinner,
  RunProgressSpinnerFactory,
} from "./run-progress-view.ts";
import {
  createRunStore,
  RUN_CAPTURE_MAX_CHARS,
  RunStoreError,
} from "./run-store.ts";
import type { RunStore } from "./run-store.ts";

interface SpinnerCall {
  op: "create" | "start" | "update" | "stop";
  text?: string;
}

const tempDirs: string[] = [];

const createTempStateEnv = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hopper-run-lifecycle-test-"));
  tempDirs.push(dir);

  return {
    stateDir: dir,
    env: { XDG_STATE_HOME: dir },
  };
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();

    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const createFakeClock = (startIso = "2026-06-01T10:00:00.000Z") => {
  let currentMs = Date.parse(startIso);

  return {
    now: () => new Date(currentMs),
    advance: (ms: number) => {
      currentMs += ms;
    },
  };
};

const createFakeSpinnerFactory = () => {
  const calls: SpinnerCall[] = [];

  const factory: RunProgressSpinnerFactory = (text?: string) => {
    calls.push({ op: "create", text });

    const spinner: RunProgressSpinner = {
      start: (startText?: string) => {
        calls.push({ op: "start", text: startText });
      },
      update: (updateText: string) => {
        calls.push({ op: "update", text: updateText });
      },
      stop: (stopText?: string) => {
        calls.push({ op: "stop", text: stopText });
      },
    };

    return spinner;
  };

  return { calls, factory };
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

const makeSuccessResult = (issueNumber: number): RunPipelineSuccess => ({
  ok: true,
  conversation: "isolated",
  issueContext: makeIssueContext(issueNumber),
  steps: [],
  runContext: [],
});

const makeCommandOk = (
  command: string,
  stdout = ""
): CommandExecutionResult => ({
  ok: true,
  status: "succeeded",
  command,
  exitCode: 0,
  stdout,
  stderr: "",
});

const makeCommandFail = (
  command: string,
  stderr = ""
): CommandExecutionResult => ({
  ok: false,
  status: "failed",
  command,
  exitCode: 1,
  signal: null,
  stdout: "",
  stderr,
});

const requireRunId = (runId: string | null): string => {
  if (runId === null) {
    throw new Error("Expected non-null runId");
  }

  return runId;
};

const wrapStore = (
  base: RunStore,
  overrides: Partial<RunStore> = {}
): RunStore => ({
  dbPath: base.dbPath,
  createRun: overrides.createRun ?? base.createRun,
  setSharedConversationId:
    overrides.setSharedConversationId ?? base.setSharedConversationId,
  setHumanWaitMs: overrides.setHumanWaitMs ?? base.setHumanWaitMs,
  upsertRunStep: overrides.upsertRunStep ?? base.upsertRunStep,
  completeRun: overrides.completeRun ?? base.completeRun,
  listRuns: overrides.listRuns ?? base.listRuns,
  getRun: overrides.getRun ?? base.getRun,
  getRunHeaders: overrides.getRunHeaders ?? base.getRunHeaders,
  deleteRuns: overrides.deleteRuns ?? base.deleteRuns,
  close: overrides.close ?? base.close,
  [Symbol.dispose]: overrides[Symbol.dispose] ?? overrides.close ?? base.close,
});

describe("createRunLifecycleSession — store ownership and degradation latching", () => {
  it("opens and closes an owned Run Store on close() and Symbol.dispose, while never closing a borrowed store", () => {
    const { env } = createTempStateEnv();
    let ownedCloseCalls = 0;

    const realOwned = createRunStore({ env });

    const trackedOwned = wrapStore(realOwned, {
      close: () => {
        ownedCloseCalls += 1;
        realOwned.close();
      },
    });

    const ownedSession = createRunLifecycleSession({
      repo: "acme/hopper",
      projectRoot: "/tmp/hopper",
      pipelineName: "work",
      conversation: "isolated",
      trigger: "issue",
      stdout: () => {},
      stderr: () => {},
      stdoutIsTTY: false,
      openRunStore: () => trackedOwned,
    });

    const run = ownedSession.beginRun({ issueContext: makeIssueContext(1) });
    expect(run.runId).not.toBeNull();
    expect(ownedSession.persistedRunCount).toBe(1);
    run.complete(makeSuccessResult(1));

    ownedSession[Symbol.dispose]();
    ownedSession.close();
    expect(ownedCloseCalls).toBe(1);

    const { env: borrowedEnv } = createTempStateEnv();
    const realBorrowed = createRunStore({ env: borrowedEnv });
    let borrowedCloseCalls = 0;

    const trackedBorrowed = wrapStore(realBorrowed, {
      close: () => {
        borrowedCloseCalls += 1;
        realBorrowed.close();
      },
    });

    try {
      const borrowedSession = createRunLifecycleSession({
        repo: "acme/hopper",
        projectRoot: "/tmp/hopper",
        pipelineName: "work",
        conversation: "isolated",
        trigger: "issue",
        stdout: () => {},
        stderr: () => {},
        stdoutIsTTY: false,
        runStore: trackedBorrowed,
      });

      borrowedSession.close();
      borrowedSession[Symbol.dispose]();
      expect(borrowedCloseCalls).toBe(0);
    } finally {
      realBorrowed.close();
    }
  });

  it("latches degradation once across a Flow on store open failure and suppresses subsequent writes", () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const clock = createFakeClock();

    const session = createRunLifecycleSession({
      repo: "acme/hopper",
      projectRoot: "/tmp/hopper",
      pipelineName: "work",
      conversation: "isolated",
      trigger: "flow",
      flowId: "flow_1",
      stdout: (line) => {
        stdout.push(line);
      },
      stderr: (line) => {
        stderr.push(line);
      },
      stdoutIsTTY: false,
      now: clock.now,
      openRunStore: () => {
        throw new RunStoreError("/tmp/runs.db", "corrupt-database", "corrupt");
      },
    });

    expect(session.isDegraded()).toBe(true);
    expect(session.persistedRunCount).toBe(0);
    expect(stderr).toEqual([
      "Run Store persistence disabled for this Flow (corrupt-database): corrupt",
    ]);

    const run1 = session.beginRun({
      issueContext: makeIssueContext(10),
      progressMode: { kind: "flow", index: 1, total: 2 },
    });

    expect(run1.runId).toBeNull();
    clock.advance(500);

    const result1 = run1.complete(makeSuccessResult(10));

    expect(result1).toEqual({
      durationMs: 500,
      runId: null,
      isDegraded: true,
    });

    const run2 = session.beginRun({
      issueContext: makeIssueContext(11),
      progressMode: { kind: "flow", index: 2, total: 2 },
    });

    expect(run2.runId).toBeNull();
    expect(stderr).toHaveLength(1);
    expect(stdout).toContain("Run: unavailable (Run Store degraded)");
  });

  it("latches degradation once on createRun, mid-run upsert, and completeRun errors while rethrowing non-RunStoreError", () => {
    const { env } = createTempStateEnv();
    const baseStore = createRunStore({ env });

    try {
      // 1. createRun failure latches and prevents second createRun call
      let createRunCalls = 0;
      const createErrStderr: string[] = [];

      const failingCreateStore = wrapStore(baseStore, {
        createRun: () => {
          createRunCalls += 1;
          throw new RunStoreError(baseStore.dbPath, "io-error", "disk full");
        },
      });

      const session1 = createRunLifecycleSession({
        repo: "acme/hopper",
        projectRoot: "/tmp/hopper",
        pipelineName: "work",
        conversation: "isolated",
        trigger: "flow",
        flowId: "flow_create",
        stdout: () => {},
        stderr: (line) => {
          createErrStderr.push(line);
        },
        stdoutIsTTY: false,
        runStore: failingCreateStore,
      });

      const r1 = session1.beginRun({ issueContext: makeIssueContext(1) });
      expect(r1.runId).toBeNull();
      expect(session1.isDegraded()).toBe(true);
      expect(session1.persistedRunCount).toBe(0);

      const r2 = session1.beginRun({ issueContext: makeIssueContext(2) });
      expect(r2.runId).toBeNull();
      expect(createRunCalls).toBe(1);
      expect(createErrStderr).toHaveLength(1);

      // 2. Mid-run upsert failure latches and suppresses completeRun + subsequent runs
      let upsertCalls = 0;
      let completeCalls = 0;
      const midErrStderr: string[] = [];
      const midErrStdout: string[] = [];

      const failingMidStore = wrapStore(baseStore, {
        upsertRunStep: () => {
          upsertCalls += 1;
          throw new RunStoreError(baseStore.dbPath, "io-error", "write failed");
        },
        completeRun: () => {
          completeCalls += 1;
        },
      });

      const session2 = createRunLifecycleSession({
        repo: "acme/hopper",
        projectRoot: "/tmp/hopper",
        pipelineName: "work",
        conversation: "isolated",
        trigger: "issue",
        stdout: (line) => {
          midErrStdout.push(line);
        },
        stderr: (line) => {
          midErrStderr.push(line);
        },
        stdoutIsTTY: false,
        runStore: failingMidStore,
      });

      const midRun = session2.beginRun({ issueContext: makeIssueContext(3) });
      expect(midRun.runId).not.toBeNull();
      expect(session2.persistedRunCount).toBe(1);

      midRun.startCommandStep({ stepName: "check", visit: 1, maxRetries: 0 });
      midRun.startCommandAttempt({
        attempt: 1,
        maxAttempts: 1,
        command: "echo hi",
      });

      const midResult = midRun.complete(makeSuccessResult(3));

      expect(upsertCalls).toBe(1);
      expect(completeCalls).toBe(0);
      expect(midResult.isDegraded).toBe(true);
      expect(midErrStderr).toEqual([
        "Run Store persistence disabled for this Run (io-error): write failed",
      ]);
      expect(midErrStdout).toContain(
        "Note: Run Store persistence was degraded for this Run; saved Run Store records may be incomplete or unavailable."
      );

      // 3. completeRun failure latches and renders degraded footer
      const completeErrStderr: string[] = [];
      const completeErrStdout: string[] = [];

      const failingCompleteStore = wrapStore(baseStore, {
        completeRun: () => {
          throw new RunStoreError(
            baseStore.dbPath,
            "io-error",
            "complete failed"
          );
        },
      });

      const session3 = createRunLifecycleSession({
        repo: "acme/hopper",
        projectRoot: "/tmp/hopper",
        pipelineName: "work",
        conversation: "isolated",
        trigger: "issue",
        stdout: (line) => {
          completeErrStdout.push(line);
        },
        stderr: (line) => {
          completeErrStderr.push(line);
        },
        stdoutIsTTY: false,
        runStore: failingCompleteStore,
      });

      const completeRun = session3.beginRun({
        issueContext: makeIssueContext(4),
      });

      const completeResult = completeRun.complete(makeSuccessResult(4));

      expect(completeResult.isDegraded).toBe(true);
      expect(session3.isDegraded()).toBe(true);
      expect(completeErrStderr).toHaveLength(1);
      expect(completeErrStdout).toContain(
        "Note: Run Store persistence was degraded for this Run; saved Run Store records may be incomplete or unavailable."
      );

      // 4. Non-RunStoreError is rethrown
      expect(() =>
        createRunLifecycleSession({
          repo: "acme/hopper",
          projectRoot: "/tmp/hopper",
          pipelineName: "work",
          conversation: "isolated",
          trigger: "issue",
          stdout: () => {},
          stderr: () => {},
          stdoutIsTTY: false,
          openRunStore: () => {
            throw new TypeError("unexpected boom");
          },
        })
      ).toThrow("unexpected boom");

      const unexpectedMidSession = createRunLifecycleSession({
        repo: "acme/hopper",
        projectRoot: "/tmp/hopper",
        pipelineName: "work",
        conversation: "isolated",
        trigger: "issue",
        stdout: () => {},
        stderr: () => {},
        stdoutIsTTY: false,
        runStore: wrapStore(baseStore, {
          upsertRunStep: () => {
            throw new RangeError("unexpected upsert error");
          },
        }),
      });

      const unexpectedRun = unexpectedMidSession.beginRun({
        issueContext: makeIssueContext(5),
      });

      expect(() => {
        unexpectedRun.startCommandStep({
          stepName: "boom",
          visit: 1,
          maxRetries: 0,
        });
      }).toThrow("unexpected upsert error");
    } finally {
      baseStore.close();
    }
  });
});

describe("RunLifecycle — progressive persistence, timing parity, context capping, and spinner handoff", () => {
  it("progressively persists prompt steps, summarization, Agent Questions, command retries, and outcome handlers with single-source duration and wait parity", () => {
    const { env } = createTempStateEnv();
    const store = createRunStore({ env });
    const clock = createFakeClock("2026-06-01T12:00:00.000Z");
    const stdout: string[] = [];

    try {
      const session = createRunLifecycleSession({
        repo: "acme/hopper",
        projectRoot: "/tmp/hopper",
        pipelineName: "work",
        conversation: "shared",
        trigger: "issue",
        stdout: (line) => {
          stdout.push(line);
        },
        stderr: () => {},
        stdoutIsTTY: false,
        now: clock.now,
        runStore: store,
      });

      const run = session.beginRun({ issueContext: makeIssueContext(42) });
      const runId = requireRunId(run.runId);

      // Step 1: prompt step with Agent Question + summarization
      clock.advance(100);
      run.startPromptStep({
        stepName: "plan",
        visit: 1,
        model: "claude-sonnet-4",
        permissions: "plan",
        promptSource: { source: "file", path: "prompts/plan.md" },
      });

      run.recordSharedConversation("conv_shared_1");
      run.recordPromptSession("conv_shared_1");

      clock.advance(400);
      run.askAgentQuestion({
        round: 1,
        attended: true,
        precedingContext: "Need clarification on target branch.",
        questions: [
          {
            prompt: "Which branch?",
            selectionMode: "single",
            options: ["main", "next"],
            allowOther: false,
            answer: { status: "unanswered" },
          },
        ],
      });

      // Verify progressive waiting round persisted in SQLite
      const midPromptRun = store.getRun(runId);
      expect(midPromptRun?.sharedConversationId).toBe("conv_shared_1");
      expect(midPromptRun?.steps).toHaveLength(1);
      expect(midPromptRun?.steps[0]?.detail.stepType).toBe("prompt");

      if (midPromptRun?.steps[0]?.detail.stepType === "prompt") {
        expect(midPromptRun.steps[0].detail.conversationId).toBe(
          "conv_shared_1"
        );
        expect(midPromptRun.steps[0].detail.agentQuestions).toHaveLength(1);
        expect(midPromptRun.steps[0].detail.agentQuestions[0]?.outcome).toBe(
          "waiting"
        );
      }

      clock.advance(2000);
      run.resolveAgentQuestion({
        outcome: "answered",
        questions: [
          {
            prompt: "Which branch?",
            selectionMode: "single",
            options: ["main", "next"],
            allowOther: false,
            answer: {
              status: "answered",
              selectedOptions: ["main"],
              otherText: null,
            },
          },
        ],
      });

      clock.advance(500);
      run.startPromptSummarization({
        model: "claude-haiku-4",
        mainTurn: {
          conversationId: "conv_shared_1",
          response: "Plan response",
          stderr: "",
          humanWaitMs: 2500,
          activeExecutionMs: 900,
        },
      });

      clock.advance(300);
      // ACP reports humanWaitMs: 2500 (> 2000 from clock), so reconciled humanWaitMs is 2500!
      run.finishPromptStep({
        status: "succeeded",
        includedPreamble: true,
        humanWaitMs: 2500,
        activeExecutionMs: 900,
        mainTurn: {
          conversationId: "conv_shared_1",
          response: "Plan response",
          stderr: "",
          humanWaitMs: 2500,
          activeExecutionMs: 900,
        },
        failure: null,
        summarization: {
          status: "succeeded",
          model: "claude-haiku-4",
          summary: "Short summary",
          stderr: "",
          durationSeconds: 0.3,
          numTurns: 1,
        },
      });

      // Step 2: command step with retry attempt and prompt outcome handler with Agent Question
      clock.advance(100);
      run.startCommandStep({ stepName: "test", visit: 1, maxRetries: 1 });
      run.startCommandAttempt({
        attempt: 1,
        maxAttempts: 2,
        command: "bun test",
      });

      clock.advance(600);
      run.finishCommandAttempt({
        result: makeCommandFail("bun test", "test failed"),
      });

      run.startOutcomeHandler({
        handlerAction: "prompt",
        branch: "onFail",
        model: "claude-sonnet-4",
        permissions: "dangerously-skip",
        promptSource: { source: "inline" },
      });

      run.recordPromptSession("conv_handler_1");
      clock.advance(200);
      run.askAgentQuestion({
        round: 1,
        attended: true,
        precedingContext: null,
        questions: [
          {
            prompt: "Update snapshot?",
            selectionMode: "single",
            options: ["Yes", "No"],
            allowOther: false,
            answer: { status: "unanswered" },
          },
        ],
      });

      clock.advance(1500);
      run.resolveAgentQuestion({
        outcome: "answered",
        questions: [
          {
            prompt: "Update snapshot?",
            selectionMode: "single",
            options: ["Yes", "No"],
            allowOther: false,
            answer: {
              status: "answered",
              selectedOptions: ["Yes"],
              otherText: null,
            },
          },
        ],
      });

      clock.advance(300);
      // ACP reports humanWaitMs: 1800 (> 1500 clock delta), so reconciled handler humanWaitMs = 1800!
      run.finishOutcomeHandler({
        handlerAction: "prompt",
        includedPreamble: false,
        humanWaitMs: 1800,
        activeExecutionMs: 500,
        result: {
          ok: true,
          conversationId: "conv_handler_1",
          response: "Fixed",
          stderr: "",
          activeExecutionMs: 500,
          humanWaitMs: 1800,
        },
        nextAction: { action: "retry", maxRetries: 1 },
      });

      run.startCommandAttempt({
        attempt: 2,
        maxAttempts: 2,
        command: "bun test",
      });

      clock.advance(400);
      run.finishCommandAttempt({
        result: makeCommandOk("bun test", "all pass"),
      });

      run.finishCommandStep({
        status: "succeeded",
        transition: { action: "continue", branch: "onSuccess" },
      });

      clock.advance(100);

      const completed = run.complete({
        ok: true,
        conversation: "shared",
        sharedConversationId: "conv_shared_1",
        issueContext: makeIssueContext(42),
        steps: [],
        runContext: [],
      });

      // Total elapsed: 100+400+2000+500+300+100+600+200+1500+300+400+100 = 6500ms
      expect(completed).toEqual({
        durationMs: 6500,
        runId,
        isDegraded: false,
      });

      const persisted = store.getRun(runId);
      expect(persisted?.status).toBe("succeeded");
      expect(persisted?.durationMs).toBe(6500);
      // Total reconciled humanWaitMs: 2500 (prompt step) + 1800 (prompt handler) = 4300
      expect(persisted?.humanWaitMs).toBe(4300);
      expect(persisted?.steps).toHaveLength(2);

      // Verify exact parity between persisted reconciled wait times and terminal output!
      expect(stdout).toContain(
        "✓ plan (prompt · claude-sonnet-4, 3.2s, 2.5s wait)"
      );
      expect(stdout).toContain(
        "  ✓ onFail (prompt · claude-sonnet-4) (2.0s, 1.8s wait)"
      );
      expect(stdout).toContain("Duration: 6.5s");
    } finally {
      store.close();
    }
  });

  it("caps oversized Agent Question precedingContext once to RUN_CAPTURE_MAX_CHARS for both persistence and terminal rendering", () => {
    const { env } = createTempStateEnv();
    const store = createRunStore({ env });
    const stdout: string[] = [];

    try {
      const session = createRunLifecycleSession({
        repo: "acme/hopper",
        projectRoot: "/tmp/hopper",
        pipelineName: "work",
        conversation: "isolated",
        trigger: "issue",
        stdout: (line) => {
          stdout.push(line);
        },
        stderr: () => {},
        stdoutIsTTY: false,
        runStore: store,
      });

      const run = session.beginRun({ issueContext: makeIssueContext(7) });
      run.startPromptStep({
        stepName: "plan",
        visit: 1,
        model: "claude-sonnet-4",
        permissions: "plan",
        promptSource: { source: "inline" },
      });

      const prefix = "A".repeat(120);
      const tail = "B".repeat(RUN_CAPTURE_MAX_CHARS);

      run.askAgentQuestion({
        round: 1,
        attended: true,
        precedingContext: `${prefix}${tail}`,
        questions: [
          {
            prompt: "Proceed?",
            selectionMode: "single",
            options: ["Yes"],
            allowOther: false,
            answer: { status: "unanswered" },
          },
        ],
      });

      const persisted = store.getRun(requireRunId(run.runId));
      const stepDetail = persisted?.steps[0]?.detail;
      expect(stepDetail?.stepType).toBe("prompt");

      if (stepDetail?.stepType === "prompt") {
        const [round] = stepDetail.agentQuestions;
        expect(round?.precedingContext).toEqual({
          text: tail,
          truncated: true,
          omittedChars: 120,
        });
      }

      // Terminal rendering received the exact same capped tail (no prefix A's)
      expect(stdout).toContain(tail);
    } finally {
      store.close();
    }
  });

  it("pauses spinner with empty string before attended Agent Questions, resumes on answered/declined, and clears saved text on handler/step completion", () => {
    const { env } = createTempStateEnv();
    const store = createRunStore({ env });
    const { calls, factory } = createFakeSpinnerFactory();
    const redactor = createSecretRedactor({ literals: ["secret_val"] });

    try {
      const session = createRunLifecycleSession({
        repo: "acme/hopper",
        projectRoot: "/tmp/hopper",
        pipelineName: "work",
        conversation: "isolated",
        trigger: "issue",
        stdout: () => {},
        stderr: () => {},
        stdoutIsTTY: true,
        spinnerFactory: factory,
        redactor,
        runStore: store,
      });

      const run = session.beginRun({ issueContext: makeIssueContext(9) });

      run.startPromptStep({
        stepName: "implement",
        visit: 1,
        model: "claude-sonnet-4",
        permissions: "dangerously-skip",
        promptSource: { source: "inline" },
      });

      // Ask -> pause with empty string, then resolve as declined -> resumes saved text
      run.askAgentQuestion({
        round: 1,
        attended: true,
        precedingContext: null,
        questions: [
          {
            prompt: "Continue?",
            selectionMode: "single",
            options: ["Yes"],
            allowOther: false,
            answer: { status: "unanswered" },
          },
        ],
      });

      run.resolveAgentQuestion({
        outcome: "declined",
        questions: [
          {
            prompt: "Continue?",
            selectionMode: "single",
            options: ["Yes"],
            allowOther: false,
            answer: { status: "skipped" },
          },
        ],
      });

      // Finish prompt step -> clears saved spinner text
      run.finishPromptStep({
        status: "succeeded",
        includedPreamble: false,
        humanWaitMs: 0,
        activeExecutionMs: 100,
        mainTurn: null,
        failure: null,
        summarization: null,
      });

      expect(calls).toEqual([
        { op: "create", text: "implement (prompt · claude-sonnet-4)..." },
        { op: "start", text: "implement (prompt · claude-sonnet-4)..." },
        { op: "stop", text: "" },
        { op: "create", text: "implement (prompt · claude-sonnet-4)..." },
        { op: "start", text: "implement (prompt · claude-sonnet-4)..." },
        { op: "stop", text: undefined },
      ]);

      // Defensive Symbol.dispose stops an active spinner if run exits unexpectedly
      calls.length = 0;
      run.startCommandStep({ stepName: "lint", visit: 1, maxRetries: 0 });
      run[Symbol.dispose]();

      expect(calls).toEqual([
        { op: "create", text: "lint (command)..." },
        { op: "start", text: "lint (command)..." },
        { op: "stop", text: undefined },
      ]);

      // Outcome handler completion clears saved spinner text and interrupted question does not resume
      calls.length = 0;
      const run2 = session.beginRun({ issueContext: makeIssueContext(10) });
      run2.startCommandStep({ stepName: "check", visit: 1, maxRetries: 1 });
      run2.startCommandAttempt({
        attempt: 1,
        maxAttempts: 2,
        command: "bun test",
      });
      run2.finishCommandAttempt({
        result: makeCommandFail("bun test"),
      });
      run2.startOutcomeHandler({
        handlerAction: "prompt",
        branch: "onFail",
        model: "claude-sonnet-4",
        permissions: "plan",
        promptSource: { source: "inline" },
      });
      run2.askAgentQuestion({
        round: 1,
        attended: true,
        precedingContext: null,
        questions: [],
      });
      run2.resolveAgentQuestion({
        outcome: "interrupted",
        questions: [],
      });
      run2.finishOutcomeHandler({
        handlerAction: "prompt",
        includedPreamble: false,
        humanWaitMs: 0,
        activeExecutionMs: 100,
        result: {
          ok: false,
          kind: "interrupted",
          message: "Interrupted",
          exitCode: null,
          status: null,
          finishedReason: null,
          agyError: null,
          deniedActions: [],
          stdout: "",
          stderr: "",
          excerpt: null,
          activeExecutionMs: 100,
          humanWaitMs: 0,
        },
      });

      // After interrupted question, spinner was paused with "" and NOT resumed!
      expect(calls.at(-1)).toEqual({ op: "stop", text: "" });
    } finally {
      store.close();
    }
  });

  it("persists failed and interrupted Run completions accurately to SQLite Run Store", () => {
    const { env } = createTempStateEnv();
    const store = createRunStore({ env });
    const clock = createFakeClock("2026-06-01T14:00:00.000Z");

    try {
      const session = createRunLifecycleSession({
        repo: "acme/hopper",
        projectRoot: "/tmp/hopper",
        pipelineName: "work",
        conversation: "isolated",
        trigger: "issue",
        stdout: () => {},
        stderr: () => {},
        stdoutIsTTY: false,
        now: clock.now,
        runStore: store,
      });

      const failedRun = session.beginRun({
        issueContext: makeIssueContext(21),
      });

      clock.advance(750);
      failedRun.complete({
        ok: false,
        kind: "command-step-stopped",
        stepName: "check",
        branch: "onFail",
        attempts: 1,
        message: "check failed",
        commandResult: makeCommandFail("bun test", "boom"),
        issueContext: makeIssueContext(21),
        completedSteps: [],
        runContext: [],
        sharedConversationId: null,
      });

      const persistedFailed = store.getRun(requireRunId(failedRun.runId));
      expect(persistedFailed?.status).toBe("failed");
      expect(persistedFailed?.durationMs).toBe(750);
      expect(persistedFailed?.failure).toEqual({
        kind: "command-step-stopped",
        stepName: "check",
        message: "check failed",
      });

      const interruptedRun = session.beginRun({
        issueContext: makeIssueContext(22),
      });

      clock.advance(250);
      interruptedRun.complete({
        ok: false,
        kind: "interrupted",
        stepName: "plan",
        message: "Interrupted by user",
        issueContext: makeIssueContext(22),
        completedSteps: [],
        runContext: [],
        sharedConversationId: null,
      });

      const persistedInterrupted = store.getRun(
        requireRunId(interruptedRun.runId)
      );

      expect(persistedInterrupted?.status).toBe("interrupted");
      expect(persistedInterrupted?.durationMs).toBe(250);
      expect(persistedInterrupted?.failure).toBeNull();
    } finally {
      store.close();
    }
  });
});

describe("RunLifecycle — fail-fast transition invariants and no-op observer", () => {
  it("throws descriptive Errors on out-of-order or impossible transitions", () => {
    const { env } = createTempStateEnv();
    const store = createRunStore({ env });

    try {
      const session = createRunLifecycleSession({
        repo: "acme/hopper",
        projectRoot: "/tmp/hopper",
        pipelineName: "work",
        conversation: "isolated",
        trigger: "issue",
        stdout: () => {},
        stderr: () => {},
        stdoutIsTTY: false,
        runStore: store,
      });

      const run = session.beginRun({ issueContext: makeIssueContext(99) });

      expect(() => {
        run.finishPromptStep({
          status: "succeeded",
          includedPreamble: false,
          humanWaitMs: 0,
          activeExecutionMs: 0,
          mainTurn: null,
          failure: null,
          summarization: null,
        });
      }).toThrow(/active prompt step/iu);

      expect(() => {
        run.recordPromptSession("conv_1");
      }).toThrow(/prompt/iu);

      expect(() => {
        run.resolveAgentQuestion({
          outcome: "declined",
          questions: [],
        });
      }).toThrow(/waiting/iu);

      run.startPromptStep({
        stepName: "plan",
        visit: 1,
        model: "claude-sonnet-4",
        permissions: "plan",
        promptSource: { source: "inline" },
      });

      expect(() => {
        run.startCommandStep({ stepName: "test", visit: 1, maxRetries: 0 });
      }).toThrow(/already active/iu);

      expect(() => {
        run.finishCommandStep({
          status: "succeeded",
          transition: { action: "continue", branch: "onSuccess" },
        });
      }).toThrow(/command step/iu);

      run.askAgentQuestion({
        round: 1,
        attended: false,
        precedingContext: null,
        questions: [],
      });

      expect(() => {
        run.askAgentQuestion({
          round: 2,
          attended: false,
          precedingContext: null,
          questions: [],
        });
      }).toThrow(/waiting/iu);

      expect(() => {
        run.finishPromptStep({
          status: "succeeded",
          includedPreamble: false,
          humanWaitMs: 0,
          activeExecutionMs: 0,
          mainTurn: null,
          failure: null,
          summarization: null,
        });
      }).toThrow(/waiting/iu);

      run.resolveAgentQuestion({
        outcome: "unattended-rejected",
        questions: [],
      });

      run.finishPromptStep({
        status: "succeeded",
        includedPreamble: false,
        humanWaitMs: 0,
        activeExecutionMs: 0,
        mainTurn: null,
        failure: null,
        summarization: null,
      });

      run.startCommandStep({ stepName: "test", visit: 1, maxRetries: 0 });

      expect(() => {
        run.finishCommandAttempt({
          result: makeCommandOk("true"),
        });
      }).toThrow(/command attempt/iu);

      run.startCommandAttempt({ attempt: 1, maxAttempts: 1, command: "true" });

      expect(() => {
        run.startOutcomeHandler({
          handlerAction: "command",
          branch: "onSuccess",
          command: "echo done",
        });
      }).toThrow(/finished/iu);

      run.finishCommandAttempt({
        result: makeCommandOk("true"),
      });

      run.startOutcomeHandler({
        handlerAction: "command",
        branch: "onSuccess",
        command: "echo done",
      });

      expect(() => {
        run.finishOutcomeHandler({
          handlerAction: "prompt",
          includedPreamble: false,
          humanWaitMs: 0,
          activeExecutionMs: 0,
          result: {
            ok: true,
            conversationId: "c1",
            response: "ok",
            stderr: "",
            activeExecutionMs: 0,
            humanWaitMs: 0,
          },
        });
      }).toThrow(/command/iu);

      run.finishOutcomeHandler({
        handlerAction: "command",
        result: makeCommandOk("echo done"),
      });

      run.finishCommandStep({
        status: "succeeded",
        transition: { action: "continue", branch: "onSuccess" },
      });

      run.complete(makeSuccessResult(99));

      expect(() => {
        run.complete(makeSuccessResult(99));
      }).toThrow(/already completed/iu);

      expect(() => {
        run.startCommandStep({ stepName: "after", visit: 1, maxRetries: 0 });
      }).toThrow(/already completed/iu);
    } finally {
      store.close();
    }
  });

  it("provides a safe no-op observer for standalone pipeline execution", () => {
    const noop = createNoopRunLifecycleObserver();

    expect(() => {
      noop.startPromptStep({
        stepName: "plan",
        visit: 1,
        model: "claude-sonnet-4",
        permissions: "plan",
        promptSource: { source: "inline" },
      });
      noop.recordSharedConversation("c1");
      noop.recordPromptSession("c1");
      noop.askAgentQuestion({
        round: 1,
        attended: false,
        precedingContext: null,
        questions: [],
      });
      noop.resolveAgentQuestion({
        outcome: "unattended-rejected",
        questions: [],
      });
      noop.finishPromptStep({
        status: "succeeded",
        includedPreamble: false,
        humanWaitMs: 0,
        activeExecutionMs: 0,
        mainTurn: null,
        failure: null,
        summarization: null,
      });
    }).not.toThrow();
  });
});
