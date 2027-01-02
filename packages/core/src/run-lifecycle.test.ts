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
    openPullRequestCount: 0,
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
  setWorkspaceMetadata:
    overrides.setWorkspaceMetadata ?? base.setWorkspaceMetadata,
  setHumanWaitMs: overrides.setHumanWaitMs ?? base.setHumanWaitMs,
  upsertRunStep: overrides.upsertRunStep ?? base.upsertRunStep,
  completeRun: overrides.completeRun ?? base.completeRun,
  listRuns: overrides.listRuns ?? base.listRuns,
  listRunsForFlow: overrides.listRunsForFlow ?? base.listRunsForFlow,
  findLatestIncompleteFlowId:
    overrides.findLatestIncompleteFlowId ?? base.findLatestIncompleteFlowId,
  findLatestRunForIssue:
    overrides.findLatestRunForIssue ?? base.findLatestRunForIssue,
  getRun: overrides.getRun ?? base.getRun,
  getRunLineage: overrides.getRunLineage ?? base.getRunLineage,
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
      // and finalizes the unfinished command step and Run in the Run Store.
      calls.length = 0;
      run.startCommandStep({ stepName: "lint", visit: 1, maxRetries: 0 });
      run[Symbol.dispose]();

      expect(calls).toEqual([
        { op: "create", text: "lint (command)..." },
        { op: "start", text: "lint (command)..." },
        { op: "stop", text: undefined },
      ]);

      const disposedRun = store.getRun(requireRunId(run.runId));
      expect(disposedRun?.status).toBe("failed");
      expect(disposedRun?.failure).toEqual({
        kind: "unexpected-error",
        stepName: "lint",
        message: "Run ended unexpectedly before completion.",
      });
      expect(disposedRun?.steps.at(-1)?.status).toBe("failed");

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

describe("RunLifecycle — unexpected exit and Symbol.dispose finalization", () => {
  it("finalizes an unfinished Run via failUnexpected with redacted message or interrupted status, skips footer, and is idempotent", () => {
    const { env } = createTempStateEnv();
    const store = createRunStore({ env });
    const clock = createFakeClock("2026-06-01T15:00:00.000Z");
    const stdout: string[] = [];
    const redactor = createSecretRedactor({ literals: ["top-secret-token"] });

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
        redactor,
        now: clock.now,
        runStore: store,
      });

      const run = session.beginRun({
        issueContext: makeIssueContext(30),
      });

      clock.advance(400);
      run.failUnexpected(new Error("boom with top-secret-token"));
      // Idempotent across repeated failUnexpected and Symbol.dispose
      clock.advance(500);
      run.failUnexpected(new Error("second error should be ignored"));
      run[Symbol.dispose]();
      run[Symbol.dispose]();

      const persisted = store.getRun(requireRunId(run.runId));
      expect(persisted?.status).toBe("failed");
      expect(persisted?.durationMs).toBe(400);
      expect(persisted?.finishedAt).toBe("2026-06-01T15:00:00.400Z");
      expect(persisted?.failure).toEqual({
        kind: "unexpected-error",
        stepName: null,
        message: "boom with [REDACTED]",
      });
      // No completion footer printed
      expect(stdout.some((line) => line.startsWith("Duration: "))).toBe(false);
      expect(stdout.some((line) => line.includes("Failed"))).toBe(false);

      // When signal is already aborted, failUnexpected marks the Run as interrupted
      const controller = new AbortController();
      controller.abort("SIGINT");

      const abortedRun = session.beginRun({
        issueContext: makeIssueContext(31),
        signal: controller.signal,
      });

      clock.advance(250);
      abortedRun.failUnexpected(new Error("aborted crash"));
      abortedRun[Symbol.dispose]();

      const persistedAborted = store.getRun(requireRunId(abortedRun.runId));
      expect(persistedAborted?.status).toBe("interrupted");
      expect(persistedAborted?.durationMs).toBe(250);
      expect(persistedAborted?.failure).toBeNull();
    } finally {
      store.close();
    }
  });

  it("finalizes an in-flight prompt Step with a waiting Agent Question round on Symbol.dispose", () => {
    const { env } = createTempStateEnv();
    const store = createRunStore({ env });
    const clock = createFakeClock("2026-06-01T15:10:00.000Z");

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

      const run = session.beginRun({
        issueContext: makeIssueContext(32),
      });

      clock.advance(100);
      run.startPromptStep({
        stepName: "plan",
        visit: 1,
        model: "claude-sonnet-4",
        permissions: "plan",
        promptSource: { source: "inline" },
      });

      clock.advance(300);
      run.askAgentQuestion({
        round: 1,
        attended: true,
        precedingContext: "Need confirmation",
        questions: [
          {
            prompt: "Deploy to prod?",
            selectionMode: "single",
            options: ["Yes", "No"],
            allowOther: false,
            answer: { status: "unanswered" },
          },
        ],
      });

      clock.advance(700);
      run[Symbol.dispose]();

      const persisted = store.getRun(requireRunId(run.runId));
      expect(persisted?.status).toBe("failed");
      expect(persisted?.durationMs).toBe(1100);
      expect(persisted?.humanWaitMs).toBe(700);
      expect(persisted?.failure).toEqual({
        kind: "unexpected-error",
        stepName: "plan",
        message: "Run ended unexpectedly before completion.",
      });

      expect(persisted?.steps).toHaveLength(1);
      const [step] = persisted?.steps ?? [];
      expect(step?.status).toBe("failed");
      expect(step?.finishedAt).toBe("2026-06-01T15:10:01.100Z");
      expect(step?.durationMs).toBe(1000);
      expect(step?.detail.stepType).toBe("prompt");

      if (step?.detail.stepType === "prompt") {
        expect(step.detail.humanWaitMs).toBe(700);
        expect(step.detail.activeExecutionMs).toBe(300);
        expect(step.detail.agentQuestions).toEqual([
          {
            round: 1,
            askedAt: "2026-06-01T15:10:00.400Z",
            resolvedAt: "2026-06-01T15:10:01.100Z",
            precedingContext: {
              text: "Need confirmation",
              truncated: false,
              omittedChars: 0,
            },
            outcome: "interrupted",
            waitMs: 700,
            questions: [
              {
                prompt: "Deploy to prod?",
                selectionMode: "single",
                options: ["Yes", "No"],
                allowOther: false,
                answer: { status: "unanswered" },
              },
            ],
          },
        ]);
      }
    } finally {
      store.close();
    }
  });

  it("finalizes an in-flight prompt Step with running summarization on Symbol.dispose (failed and interrupted)", () => {
    const { env } = createTempStateEnv();
    const store = createRunStore({ env });
    const clock = createFakeClock("2026-06-01T15:20:00.000Z");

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

      // 1. Non-aborted -> failed summarization with valid RunPromptFailure
      const failedRun = session.beginRun({
        issueContext: makeIssueContext(33),
      });

      failedRun.startPromptStep({
        stepName: "implement",
        visit: 1,
        model: "claude-sonnet-4",
        permissions: "dangerously-skip",
        promptSource: { source: "inline" },
      });

      clock.advance(500);
      failedRun.startPromptSummarization({
        model: "gemini-2.5-flash",
        mainTurn: {
          conversationId: "conv_sum_1",
          response: "Implemented feature",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 500,
        },
      });

      clock.advance(400);
      failedRun[Symbol.dispose]();

      const persistedFailed = store.getRun(requireRunId(failedRun.runId));
      expect(persistedFailed?.status).toBe("failed");
      const [failedStep] = persistedFailed?.steps ?? [];
      expect(failedStep?.status).toBe("failed");
      expect(failedStep?.durationMs).toBe(900);
      expect(failedStep?.detail.stepType).toBe("prompt");

      if (failedStep?.detail.stepType === "prompt") {
        expect(failedStep.detail.activeExecutionMs).toBe(900);
        expect(failedStep.detail.summarization).toEqual({
          status: "failed",
          model: "gemini-2.5-flash",
          startedAt: "2026-06-01T15:20:00.500Z",
          finishedAt: "2026-06-01T15:20:00.900Z",
          failure: {
            kind: "agy-error",
            message: "Run ended unexpectedly before completion.",
            exitCode: null,
            status: null,
            finishedReason: null,
            agyError: null,
            deniedActions: [],
            stdout: { text: "", truncated: false, omittedChars: 0 },
            stderr: { text: "", truncated: false, omittedChars: 0 },
          },
        });
      }

      // 2. Aborted -> interrupted summarization with valid RunPromptFailure
      const controller = new AbortController();

      const interruptedRun = session.beginRun({
        issueContext: makeIssueContext(34),
        signal: controller.signal,
      });

      interruptedRun.startPromptStep({
        stepName: "review",
        visit: 1,
        model: "claude-sonnet-4",
        permissions: "plan",
        promptSource: { source: "inline" },
      });

      clock.advance(200);
      interruptedRun.startPromptSummarization({
        model: "gemini-2.5-flash",
        mainTurn: {
          conversationId: "conv_sum_2",
          response: "Reviewed",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 200,
        },
      });

      clock.advance(300);
      controller.abort("SIGTERM");
      interruptedRun[Symbol.dispose]();

      const persistedInterrupted = store.getRun(
        requireRunId(interruptedRun.runId)
      );

      expect(persistedInterrupted?.status).toBe("interrupted");
      const [interruptedStep] = persistedInterrupted?.steps ?? [];
      expect(interruptedStep?.status).toBe("interrupted");
      expect(interruptedStep?.detail.stepType).toBe("prompt");

      if (interruptedStep?.detail.stepType === "prompt") {
        expect(interruptedStep.detail.activeExecutionMs).toBe(500);
        expect(interruptedStep.detail.summarization?.status).toBe(
          "interrupted"
        );

        if (interruptedStep.detail.summarization?.status === "interrupted") {
          expect(interruptedStep.detail.summarization.failure.kind).toBe(
            "interrupted"
          );
          expect(interruptedStep.detail.summarization.finishedAt).toBe(
            "2026-06-01T15:20:01.400Z"
          );
        }
      }
    } finally {
      store.close();
    }
  });

  it("finalizes an in-flight command Step with a running attempt on failUnexpected", () => {
    const { env } = createTempStateEnv();
    const store = createRunStore({ env });
    const clock = createFakeClock("2026-06-01T15:30:00.000Z");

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

      const attemptRun = session.beginRun({
        issueContext: makeIssueContext(35),
      });

      attemptRun.startCommandStep({
        stepName: "test",
        visit: 1,
        maxRetries: 1,
      });

      clock.advance(100);
      attemptRun.startCommandAttempt({
        attempt: 1,
        maxAttempts: 2,
        command: "bun test",
      });

      clock.advance(400);
      attemptRun.failUnexpected(new Error("shell runner crashed"));

      const persistedAttempt = store.getRun(requireRunId(attemptRun.runId));
      expect(persistedAttempt?.status).toBe("failed");
      expect(persistedAttempt?.failure).toEqual({
        kind: "unexpected-error",
        stepName: "test",
        message: "shell runner crashed",
      });

      const [attemptStep] = persistedAttempt?.steps ?? [];
      expect(attemptStep?.status).toBe("failed");
      expect(attemptStep?.durationMs).toBe(500);
      expect(attemptStep?.detail.stepType).toBe("command");

      if (attemptStep?.detail.stepType === "command") {
        expect(attemptStep.detail.attempts).toHaveLength(1);
        const [attempt] = attemptStep.detail.attempts;
        expect(attempt?.durationMs).toBe(400);
        expect(attempt?.finishedAt).toBe("2026-06-01T15:30:00.500Z");
        expect(attempt?.outcome).toEqual({
          status: "error",
          errorMessage: "shell runner crashed",
          stdout: { text: "", truncated: false, omittedChars: 0 },
          stderr: { text: "", truncated: false, omittedChars: 0 },
        });
      }
    } finally {
      store.close();
    }
  });

  it("finalizes an in-flight command Step with an active command Outcome Handler on Symbol.dispose when aborted", () => {
    const { env } = createTempStateEnv();
    const store = createRunStore({ env });
    const clock = createFakeClock("2026-06-01T15:30:00.500Z");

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

      const abortController = new AbortController();

      const cmdHandlerRun = session.beginRun({
        issueContext: makeIssueContext(36),
        signal: abortController.signal,
      });

      cmdHandlerRun.startCommandStep({
        stepName: "lint",
        visit: 1,
        maxRetries: 0,
      });
      cmdHandlerRun.startCommandAttempt({
        attempt: 1,
        maxAttempts: 1,
        command: "bun run check",
      });
      clock.advance(100);
      cmdHandlerRun.finishCommandAttempt({
        result: makeCommandFail("bun run check"),
      });
      cmdHandlerRun.startOutcomeHandler({
        handlerAction: "command",
        branch: "onFail",
        command: "bun run fix",
      });

      clock.advance(250);
      abortController.abort("SIGINT");
      cmdHandlerRun[Symbol.dispose]();

      const persistedCmdHandler = store.getRun(
        requireRunId(cmdHandlerRun.runId)
      );

      expect(persistedCmdHandler?.status).toBe("interrupted");
      const [cmdHandlerStep] = persistedCmdHandler?.steps ?? [];
      expect(cmdHandlerStep?.status).toBe("interrupted");
      expect(cmdHandlerStep?.detail.stepType).toBe("command");

      if (cmdHandlerStep?.detail.stepType === "command") {
        const handler = cmdHandlerStep.detail.attempts[0]?.outcomeHandler;
        expect(handler?.handlerAction).toBe("command");

        if (handler?.handlerAction === "command") {
          expect(handler.durationMs).toBe(250);
          expect(handler.finishedAt).toBe("2026-06-01T15:30:00.850Z");
          expect(handler.outcome).toEqual({
            status: "interrupted",
            stdout: { text: "", truncated: false, omittedChars: 0 },
            stderr: { text: "", truncated: false, omittedChars: 0 },
          });
        }
      }
    } finally {
      store.close();
    }
  });

  it("finalizes an in-flight command Step with an active prompt Outcome Handler and waiting Agent Question on Symbol.dispose", () => {
    const { env } = createTempStateEnv();
    const store = createRunStore({ env });
    const clock = createFakeClock("2026-06-01T15:35:00.000Z");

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

      const promptHandlerRun = session.beginRun({
        issueContext: makeIssueContext(37),
      });

      promptHandlerRun.startCommandStep({
        stepName: "build",
        visit: 1,
        maxRetries: 0,
      });
      promptHandlerRun.startCommandAttempt({
        attempt: 1,
        maxAttempts: 1,
        command: "bun run build",
      });
      clock.advance(100);
      promptHandlerRun.finishCommandAttempt({
        result: makeCommandFail("bun run build"),
      });
      promptHandlerRun.startOutcomeHandler({
        handlerAction: "prompt",
        branch: "onFail",
        model: "claude-sonnet-4",
        permissions: "dangerously-skip",
        promptSource: { source: "inline" },
      });
      clock.advance(200);
      promptHandlerRun.askAgentQuestion({
        round: 1,
        attended: true,
        precedingContext: null,
        questions: [
          {
            prompt: "Retry build?",
            selectionMode: "single",
            options: ["Yes", "No"],
            allowOther: false,
            answer: { status: "unanswered" },
          },
        ],
      });

      clock.advance(600);
      promptHandlerRun[Symbol.dispose]();

      const persistedPromptHandler = store.getRun(
        requireRunId(promptHandlerRun.runId)
      );

      expect(persistedPromptHandler?.status).toBe("failed");
      expect(persistedPromptHandler?.humanWaitMs).toBe(600);
      expect(persistedPromptHandler?.failure).toEqual({
        kind: "unexpected-error",
        stepName: "build",
        message: "Run ended unexpectedly before completion.",
      });

      const [promptHandlerStep] = persistedPromptHandler?.steps ?? [];
      expect(promptHandlerStep?.status).toBe("failed");
      expect(promptHandlerStep?.durationMs).toBe(900);
      expect(promptHandlerStep?.detail.stepType).toBe("command");

      if (promptHandlerStep?.detail.stepType === "command") {
        const handler = promptHandlerStep.detail.attempts[0]?.outcomeHandler;
        expect(handler?.handlerAction).toBe("prompt");

        if (handler?.handlerAction === "prompt") {
          expect(handler.status).toBe("failed");
          expect(handler.durationMs).toBe(800);
          expect(handler.humanWaitMs).toBe(600);
          expect(handler.activeExecutionMs).toBe(200);
          expect(handler.agentQuestions).toHaveLength(1);
          expect(handler.agentQuestions[0]?.outcome).toBe("interrupted");
        }
      }
    } finally {
      store.close();
    }
  });

  it("swallows secondary errors during Symbol.dispose to prevent SuppressedError while preserving RunStoreError degradation", () => {
    const { env } = createTempStateEnv();
    const backingStore = createRunStore({ env });
    const stderr: string[] = [];

    try {
      // 1. Non-RunStoreError thrown in completeRun during using unwinding must not produce SuppressedError
      const throwingStore: RunStore = {
        ...backingStore,
        completeRun: () => {
          throw new Error("secondary cleanup boom");
        },
      };

      const session1 = createRunLifecycleSession({
        repo: "acme/hopper",
        projectRoot: "/tmp/hopper",
        pipelineName: "work",
        conversation: "isolated",
        trigger: "issue",
        stdout: () => {},
        stderr: () => {},
        stdoutIsTTY: false,
        runStore: throwingStore,
      });

      const originalError = new Error("original pipeline crash");
      let caught: Error | null = null;

      try {
        using run = session1.beginRun({
          issueContext: makeIssueContext(38),
        });

        run.startPromptStep({
          stepName: "plan",
          visit: 1,
          model: "claude-sonnet-4",
          permissions: "plan",
          promptSource: { source: "inline" },
        });

        throw originalError;
      } catch (error) {
        caught = error instanceof Error ? error : new Error(String(error));
      }

      expect(caught).toBe(originalError);
      expect(caught instanceof SuppressedError).toBe(false);

      // 2. RunStoreError during Symbol.dispose latches degradation and warns once on stderr without throwing
      const degradedStore: RunStore = {
        ...backingStore,
        completeRun: () => {
          throw new RunStoreError(
            backingStore.dbPath,
            "io-error",
            "Disk full during dispose"
          );
        },
      };

      const session2 = createRunLifecycleSession({
        repo: "acme/hopper",
        projectRoot: "/tmp/hopper",
        pipelineName: "work",
        conversation: "isolated",
        trigger: "issue",
        stdout: () => {},
        stderr: (line) => {
          stderr.push(line);
        },
        stdoutIsTTY: false,
        runStore: degradedStore,
      });

      expect(() => {
        using run = session2.beginRun({
          issueContext: makeIssueContext(39),
        });

        void run.runId;
      }).not.toThrow();

      expect(session2.isDegraded()).toBe(true);
      expect(stderr).toHaveLength(1);
      expect(stderr[0]).toContain(
        "Run Store persistence disabled for this Run (io-error):"
      );
    } finally {
      backingStore.close();
    }
  });

  it("persists slashCommands on prompt Steps and prompt Outcome Handlers and renders them in live progress", () => {
    const { stateDir } = createTempStateEnv();
    const dbPath = path.join(stateDir, "runs.db");
    const store = createRunStore({ dbPath });
    const stdout: string[] = [];

    try {
      const clock = createFakeClock();

      using session = createRunLifecycleSession({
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
        now: clock.now,
        runStore: store,
      });

      const run = session.beginRun({
        issueContext: makeIssueContext(314),
      });

      run.startPromptStep({
        stepName: "browser-verify",
        visit: 1,
        model: "gemini-2.5-pro",
        permissions: "auto",
        promptSource: { source: "inline" },
        slashCommands: ["/tdd", "/browser"],
      });
      clock.advance(1500);
      run.finishPromptStep({
        status: "succeeded",
        includedPreamble: true,
        humanWaitMs: 0,
        activeExecutionMs: 1500,
        mainTurn: {
          conversationId: "conv-1",
          response: "Verified",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 1500,
        },
        failure: null,
        summarization: null,
      });

      run.startCommandStep({
        stepName: "web-build",
        visit: 1,
        maxRetries: 0,
      });
      run.startCommandAttempt({
        attempt: 1,
        maxAttempts: 1,
        command: "bun run build",
      });
      clock.advance(500);
      run.finishCommandAttempt({
        result: {
          ok: true,
          status: "succeeded",
          command: "bun run build",
          exitCode: 0,
          stdout: "ok",
          stderr: "",
        },
      });
      run.startOutcomeHandler({
        handlerAction: "prompt",
        branch: "onSuccess",
        model: "gemini-2.5-pro",
        permissions: "auto",
        promptSource: { source: "inline" },
        slashCommands: ["/browser"],
      });
      clock.advance(1000);
      run.finishOutcomeHandler({
        handlerAction: "prompt",
        result: {
          ok: true,
          conversationId: "conv-2",
          response: "Checked",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 1000,
        },
        includedPreamble: false,
        humanWaitMs: 0,
        activeExecutionMs: 1000,
        nextAction: { action: "continue" },
      });
      run.finishCommandStep({
        status: "succeeded",
        transition: { action: "continue", branch: "onSuccess" },
      });

      run.complete({
        ok: true,
        conversation: "isolated",
        issueContext: makeIssueContext(314),
        steps: [],
        runContext: [],
      });

      expect(stdout).toContain(
        "▸ browser-verify (prompt · gemini-2.5-pro · /tdd /browser)"
      );
      expect(stdout).toContain(
        "✓ browser-verify (prompt · gemini-2.5-pro · /tdd /browser, 1.5s)"
      );
      expect(stdout).toContain(
        "  ▸ onSuccess (prompt · gemini-2.5-pro · /browser)"
      );
      expect(stdout).toContain(
        "  ✓ onSuccess (prompt · gemini-2.5-pro · /browser) (1.0s)"
      );

      expect(run.runId).not.toBeNull();
      const persisted = store.getRun(run.runId ?? "");
      expect(persisted?.steps[0]?.detail.stepType).toBe("prompt");

      if (persisted?.steps[0]?.detail.stepType === "prompt") {
        expect(persisted.steps[0].detail.slashCommands).toEqual([
          "/tdd",
          "/browser",
        ]);
      }

      expect(persisted?.steps[1]?.detail.stepType).toBe("command");

      if (persisted?.steps[1]?.detail.stepType === "command") {
        const handler = persisted.steps[1].detail.attempts[0]?.outcomeHandler;
        expect(handler?.handlerAction).toBe("prompt");

        if (handler?.handlerAction === "prompt") {
          expect(handler.slashCommands).toEqual(["/browser"]);
        }
      }
    } finally {
      store.close();
    }
  });

  it("persists per-step effective conversation mode in Run Store prompt step details", () => {
    const { stateDir } = createTempStateEnv();
    const dbPath = path.join(stateDir, "runs.db");
    const store = createRunStore({ dbPath });

    try {
      const clock = createFakeClock();

      using session = createRunLifecycleSession({
        repo: "acme/hopper",
        projectRoot: "/tmp/hopper",
        pipelineName: "work-shared",
        conversation: "shared",
        trigger: "issue",
        stdout: () => {},
        stderr: () => {},
        stdoutIsTTY: false,
        now: clock.now,
        runStore: store,
      });

      const run = session.beginRun({
        issueContext: makeIssueContext(361),
      });

      run.startPromptStep({
        stepName: "implement",
        visit: 1,
        conversation: "shared",
        model: "gemini-4-neon-high",
        permissions: "auto",
        promptSource: { source: "inline" },
      });
      clock.advance(1000);
      run.finishPromptStep({
        status: "succeeded",
        includedPreamble: true,
        humanWaitMs: 0,
        activeExecutionMs: 1000,
        mainTurn: {
          conversationId: "shared-conv",
          response: "Done",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 1000,
        },
        failure: null,
        summarization: null,
      });

      run.startPromptStep({
        stepName: "ship",
        visit: 1,
        conversation: "isolated",
        model: "gemini-4-carbon-low",
        permissions: "dangerously-skip",
        promptSource: { source: "inline" },
      });
      clock.advance(500);
      run.finishPromptStep({
        status: "succeeded",
        includedPreamble: true,
        humanWaitMs: 0,
        activeExecutionMs: 500,
        mainTurn: {
          conversationId: "isolated-conv",
          response: "Shipped",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 500,
        },
        failure: null,
        summarization: null,
      });

      run.complete({
        ok: true,
        conversation: "shared",
        sharedConversationId: "shared-conv",
        issueContext: makeIssueContext(361),
        steps: [],
        runContext: [],
      });

      const persisted = store.getRun(run.runId ?? "");
      expect(persisted?.steps).toHaveLength(2);

      expect(persisted?.steps[0]?.detail.stepType).toBe("prompt");

      if (persisted?.steps[0]?.detail.stepType === "prompt") {
        expect(persisted.steps[0].detail.conversation).toBe("shared");
      }

      expect(persisted?.steps[1]?.detail.stepType).toBe("prompt");

      if (persisted?.steps[1]?.detail.stepType === "prompt") {
        expect(persisted.steps[1].detail.conversation).toBe("isolated");
      }
    } finally {
      store.close();
    }
  });
});
