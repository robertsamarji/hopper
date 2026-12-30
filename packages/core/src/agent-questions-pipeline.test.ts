import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AgyReadiness } from "./agy-readiness.ts";
import { createAgyTurnTransport } from "./agy-turn-transport.ts";
import type {
  AgentQuestion,
  AgentQuestionAnswer,
} from "./agy-turn-transport.ts";
import type { OpenRepositoryIssue } from "./flow-filter.ts";
import { executeFlow } from "./flow.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import { HOPPER_CONFIG_FILENAME } from "./hopper-config-schema.ts";
import type {
  HopperConfig,
  IsolatedPipeline,
  SharedPipeline,
} from "./hopper-config-schema.ts";
import { executeIssue } from "./issue.ts";
import { runPipeline } from "./pipeline-runner.ts";
import type { AgentQuestionPromptDriver } from "./pipeline-runner.ts";
import { createSecretRedactor } from "./redaction.ts";
import { HOPPER_STEP_SUMMARIZATION_PROMPT } from "./run-context.ts";
import { createRunLifecycleSession } from "./run-lifecycle.ts";
import type { RunProgressSpinner } from "./run-progress-view.ts";
import { createRunStore } from "./run-store.ts";
import {
  CI_ENV_VARS,
  EXIT_CANCELLED,
  EXIT_TERMINATED,
  isCIEnv,
} from "./runtime.ts";
import { createFakeAgyHarness } from "./testing/fake-agy-harness.ts";
import { createFakeAgyReadiness } from "./testing/fake-agy-readiness.ts";
import { createFakeAgyTurnTransport } from "./testing/fake-agy-transport.ts";
import { createFakeRunHost } from "./testing/fake-run-host.ts";
import { createLifecycleSpy } from "./testing/run-lifecycle-spy.ts";

const tempDirs: string[] = [];

const makeTempProject = (config: HopperConfig): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hopper-aq-policy-"));
  tempDirs.push(dir);
  writeFileSync(
    path.join(dir, HOPPER_CONFIG_FILENAME),
    JSON.stringify(config, null, 2),
    "utf-8"
  );

  return dir;
};

const TEST_REPO = { owner: "acme", repo: "hopper" };
const TEST_AUTH: ResolvedGitHubAuth = { kind: "gh-cli" };

const DEFAULT_FLOW_FILTER: HopperConfig["flow"] = {
  includeLabels: { mode: "match-all", labels: ["ready-for-agent"] },
  excludeLabels: { mode: "any", labels: ["blocked"] },
  skipParentIssues: true,
  skipBlockedIssues: true,
  skipIssuesWithOpenPr: true,
  excludeIssueTypes: { mode: "any", types: ["Epic"] },
};

const makeIssueContext = (
  issueNumber = 42,
  state = "OPEN"
): GitHubIssueContext => ({
  issue: {
    number: issueNumber,
    url: `https://github.com/acme/hopper/issues/${issueNumber}`,
    title: `Issue #${issueNumber}`,
    state,
    issueType: "Task",
    subIssuesSummary: { total: 0 },
    issueDependenciesSummary: { blockedBy: 0 },
    openPullRequestCount: 0,
    labels: ["ready-for-agent"],
    body: "Issue body",
    comments: [],
  },
  parent: null,
});

const makeOpenIssue = (issueNumber: number): OpenRepositoryIssue => ({
  number: issueNumber,
  url: `https://github.com/acme/hopper/issues/${issueNumber}`,
  title: `Issue #${issueNumber}`,
  labels: ["ready-for-agent"],
  issueType: "Task",
  subIssuesSummary: { total: 0 },
  issueDependenciesSummary: { blockedBy: 0 },
  openPullRequestCount: 0,
});

const createReadyAgyReadiness = (): AgyReadiness =>
  createFakeAgyReadiness({
    discoverModels: {
      ok: true,
      models: [{ slug: "claude-sonnet-4", label: "Claude Sonnet 4" }],
      slugs: new Set(["claude-sonnet-4"]),
    },
  }).readiness;

const makeRetryPipeline = (): IsolatedPipeline => ({
  conversation: "isolated",
  steps: [
    {
      name: "test",
      type: "command",
      command: "bun test",
      timeoutSeconds: 30,
      addToContext: { mode: "basic" },
      onSuccess: { action: "continue" },
      onFail: {
        action: "prompt",
        model: "claude-sonnet-4",
        permissions: "accept-edits",
        timeoutSeconds: 60,
        prompt: { source: "inline", text: "Fix test" },
        maxOutputChars: 4000,
        // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler uses `then`.
        then: { action: "retry", maxRetries: 2 },
      },
    },
  ],
});

const SINGLE_QUESTION_SCHEMA = {
  type: "object",
  properties: {
    q1: {
      type: "string",
      title: "Which auth strategy should we use?",
      oneOf: [
        { const: "jwt", title: "JWT" },
        { const: "session", title: "Session" },
      ],
    },
    q1_other: { type: "string" },
  },
};

const TWO_QUESTIONS_SCHEMA = {
  type: "object",
  properties: {
    q1: {
      type: "string",
      title: "Which auth strategy should we use?",
      oneOf: [
        { const: "jwt", title: "JWT" },
        { const: "session", title: "Session" },
      ],
    },
    q1_other: { type: "string" },
    q2: {
      type: "string",
      title: "Include rate limiting?",
      oneOf: [
        { const: "yes", title: "Yes" },
        { const: "no", title: "No" },
      ],
    },
  },
};

const makeAnswerDriver =
  (
    select: (questions: readonly AgentQuestion[]) => AgentQuestionAnswer[]
  ): AgentQuestionPromptDriver =>
  async ({ questions }) => {
    const answers = select(questions);

    return await Promise.resolve({
      status: "completed",
      answers,
      scrollbackLines: [],
    });
  };

const makePromptPipelineConfig = (): HopperConfig => ({
  version: 1,
  defaultPipeline: "work",
  workspace: { mode: "in-place" },
  flow: DEFAULT_FLOW_FILTER,
  pipelines: {
    work: {
      conversation: "isolated",
      steps: [
        {
          name: "implement",
          type: "prompt",
          model: "claude-sonnet-4",
          permissions: "accept-edits",
          timeoutSeconds: 60,
          prompt: { source: "inline", text: "Implement #{{issue.number}}" },
          addToContext: { mode: "none" },
        },
      ],
    },
  },
});

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();

    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("isCIEnv", () => {
  it("detects every supported CI environment variable and ignores empty/false/0 values", () => {
    expect(isCIEnv({})).toBe(false);
    expect(isCIEnv({ CI: "", GITHUB_ACTIONS: "false", TRAVIS: "0" })).toBe(
      false
    );

    for (const key of CI_ENV_VARS) {
      expect(isCIEnv({ [key]: "true" })).toBe(true);
      expect(isCIEnv({ [key]: "1" })).toBe(true);
    }
  });
});

describe("Attended vs. unattended policy matrix (executeIssue & executeFlow)", () => {
  it("runs attended hopper issue on TTY & !isCI with and without --yes and resumes the same ACP turn", async () => {
    for (const yes of [false, true]) {
      const projectDir = makeTempProject(makePromptPipelineConfig());

      const store = createRunStore({
        dbPath: path.join(projectDir, "runs.db"),
      });

      const harness = createFakeAgyHarness({
        acpTurns: [
          {
            sessionId: "conv-attended-1",
            elicitations: [
              {
                id: "elic-1",
                toolCallId: "tc-1",
                toolCallName: "ask_question",
                mode: "form",
                message: "Need clarification",
                requestedSchema: SINGLE_QUESTION_SCHEMA,
                chunksBefore: ["Analyzing auth requirements..."],
                chunksAfter: ["Implemented JWT auth."],
              },
            ],
            finalChunks: ["All done."],
          },
        ],
      });

      let promptCalled = 0;

      const fake = createFakeRunHost({
        cwd: projectDir,
        env: harness.env({ PATH: process.env.PATH }),
        tty: {
          stdinIsTTY: true,
          stdoutIsTTY: true,
          isCI: false,
          promptAgentQuestions: makeAnswerDriver((questions) => {
            promptCalled += 1;
            const [q1] = questions;

            if (q1 === undefined) {
              return [];
            }

            return [
              {
                status: "answered",
                questionIndex: q1.index,
                selectedValues: ["jwt"],
                otherText: null,
              },
            ];
          }),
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
        agy: {
          readiness: createReadyAgyReadiness(),
          transport: createAgyTurnTransport(),
        },
      });

      try {
        // oxlint-disable-next-line no-await-in-loop -- Sequentially test both --yes=false and --yes=true.
        const result = await executeIssue(["42"], { yes }, fake.host);

        expect(result.exitCode).toBe(0);
        expect(promptCalled).toBe(1);

        const wireIn = harness
          .readTranscript()
          .filter((entry) => entry.kind === "wire" && entry.direction === "in");

        expect(
          wireIn.some(
            (entry) =>
              entry.kind === "wire" &&
              entry.message.id === "elic-1" &&
              JSON.stringify(entry.message.result) ===
                JSON.stringify({ action: "accept", content: { q1: "jwt" } })
          )
        ).toBe(true);

        const saved = store.getRun(store.listRuns()[0]?.id ?? "");
        expect(saved?.status).toBe("succeeded");
        expect(saved?.steps[0]?.detail.stepType).toBe("prompt");

        if (saved?.steps[0]?.detail.stepType === "prompt") {
          expect(saved.steps[0].detail.agentQuestions).toHaveLength(1);
          expect(saved.steps[0].detail.agentQuestions[0]?.outcome).toBe(
            "answered"
          );
        }
      } finally {
        harness.cleanup();
        store.close();
      }
    }
  });

  it("fails fast with session/cancel (never decline) on non-TTY and every CI env var, preserving deniedActions precedence and remediation", async () => {
    const cases: {
      label: string;
      stdinIsTTY: boolean;
      stdoutIsTTY: boolean;
      extraEnv: Record<string, string>;
      expectedRemediationSnippet: string;
    }[] = [
      {
        label: "non-tty",
        stdinIsTTY: false,
        stdoutIsTTY: true,
        extraEnv: {},
        expectedRemediationSnippet: "non-interactive terminal",
      },
      ...CI_ENV_VARS.map((key) => ({
        label: `ci:${key}`,
        stdinIsTTY: true,
        stdoutIsTTY: true,
        extraEnv: { [key]: "1" },
        expectedRemediationSnippet: "CI environment",
      })),
    ];

    for (const testCase of cases) {
      const projectDir = makeTempProject(makePromptPipelineConfig());

      const store = createRunStore({
        dbPath: path.join(projectDir, "runs.db"),
      });

      const harness = createFakeAgyHarness({
        acpTurns: [
          {
            sessionId: `conv-unattended-${testCase.label}`,
            permissionRequests: [{ name: "command", title: "Bash" }],
            elicitations: [
              {
                id: "elic-unattended",
                toolCallId: "tc-unattended",
                toolCallName: "ask_question",
                mode: "form",
                message: "Clarify",
                requestedSchema: SINGLE_QUESTION_SCHEMA,
              },
            ],
          },
        ],
      });

      const fake = createFakeRunHost({
        cwd: projectDir,
        env: harness.env({ PATH: process.env.PATH, ...testCase.extraEnv }),
        tty: {
          stdinIsTTY: testCase.stdinIsTTY,
          stdoutIsTTY: testCase.stdoutIsTTY,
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
        agy: {
          readiness: createReadyAgyReadiness(),
          transport: createAgyTurnTransport(),
        },
      });

      try {
        // oxlint-disable-next-line no-await-in-loop -- Sequentially verify each unattended environment case.
        const result = await executeIssue(["42"], { yes: true }, fake.host);

        expect(result.exitCode).toBe(1);

        const wireIn = harness
          .readTranscript()
          .filter((entry) => entry.kind === "wire" && entry.direction === "in");

        expect(
          wireIn.some(
            (entry) =>
              entry.kind === "wire" && entry.message.method === "session/cancel"
          )
        ).toBe(true);
        expect(
          wireIn.some(
            (entry) =>
              entry.kind === "wire" &&
              entry.message.id === "elic-unattended" &&
              JSON.stringify(entry.message.result).includes("decline")
          )
        ).toBe(false);

        const liveOutput = fake.stdoutLines.join("\n");
        expect(liveOutput).not.toContain("? implement: Agent has a question");
        expect(liveOutput).toContain("Which auth strategy should we use?");
        expect(liveOutput).toContain(testCase.expectedRemediationSnippet);
        expect(liveOutput).toContain("hopper issue 42");

        const saved = store.getRun(store.listRuns()[0]?.id ?? "");
        expect(saved?.status).toBe("failed");

        if (saved?.steps[0]?.detail.stepType === "prompt") {
          expect(saved.steps[0].detail.failure?.kind).toBe(
            "unattended-agent-question"
          );
          expect(saved.steps[0].detail.failure?.deniedActions).toEqual([
            { action: "command", display_name: "Bash" },
          ]);
          expect(saved.steps[0].detail.agentQuestions[0]?.outcome).toBe(
            "unattended-rejected"
          );
        }
      } finally {
        harness.cleanup();
        store.close();
      }
    }
  });

  it("keeps hopper flow always unattended even on a TTY and respects --continue-on-error", async () => {
    const projectDir = makeTempProject(makePromptPipelineConfig());
    const store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });

    const harness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-flow-1",
          elicitations: [
            {
              id: "elic-flow-1",
              toolCallId: "tc-flow-1",
              toolCallName: "ask_question",
              mode: "form",
              message: "Need input",
              requestedSchema: SINGLE_QUESTION_SCHEMA,
            },
          ],
        },
        {
          sessionId: "conv-flow-2",
          finalChunks: ["Issue 2 completed cleanly."],
        },
      ],
    });

    const fake = createFakeRunHost({
      cwd: projectDir,
      env: harness.env({ PATH: process.env.PATH }),
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
      },
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () => await Promise.resolve(TEST_REPO),
        resolveAuth: async () => await Promise.resolve(TEST_AUTH),
        fetchOpenIssues: async () =>
          await Promise.resolve({
            ok: true,
            issues: [makeOpenIssue(10), makeOpenIssue(11)],
          }),
        fetchIssueContext: async ({ issueNumber }) =>
          await Promise.resolve({
            ok: true,
            context: makeIssueContext(issueNumber),
          }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const result = await executeFlow(
        [],
        { yes: true, continueOnError: true },
        fake.host
      );

      expect(result.exitCode).toBe(1);

      const output = fake.stdoutLines.join("\n");
      expect(output).not.toContain("? implement: Agent has a question");
      expect(output).toContain("`hopper flow` runs unattended by default.");
      expect(output).toContain("hopper issue 10");
      expect(output).toContain("Executed: 2 (1 succeeded, 1 failed)");

      const runs = store.listRuns();
      expect(runs).toHaveLength(2);
    } finally {
      harness.cleanup();
      store.close();
    }
  });

  it("exits 130 on Ctrl+C/Esc cancel and 143 on SIGTERM during an attended Agent Question", async () => {
    // 1. Ctrl+C / Esc cancel -> exit 130
    {
      const projectDir = makeTempProject(makePromptPipelineConfig());

      const store = createRunStore({
        dbPath: path.join(projectDir, "runs.db"),
      });

      const harness = createFakeAgyHarness({
        acpTurns: [
          {
            sessionId: "conv-esc",
            elicitations: [
              {
                id: "elic-esc",
                toolCallId: "tc-esc",
                toolCallName: "ask_question",
                mode: "form",
                message: "Pick one",
                requestedSchema: SINGLE_QUESTION_SCHEMA,
              },
            ],
          },
        ],
      });

      const fake = createFakeRunHost({
        cwd: projectDir,
        env: harness.env({ PATH: process.env.PATH }),
        tty: {
          stdinIsTTY: true,
          stdoutIsTTY: true,
          isCI: false,
          promptAgentQuestions: async () =>
            await Promise.resolve({ status: "cancelled", reason: "escape" }),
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
        agy: {
          readiness: createReadyAgyReadiness(),
          transport: createAgyTurnTransport(),
        },
      });

      try {
        const result = await executeIssue(["42"], {}, fake.host);

        expect(result.exitCode).toBe(EXIT_CANCELLED);
        const saved = store.getRun(store.listRuns()[0]?.id ?? "");
        expect(saved?.status).toBe("interrupted");
      } finally {
        harness.cleanup();
        store.close();
      }
    }

    // 2. SIGTERM -> exit 143
    {
      const projectDir = makeTempProject(makePromptPipelineConfig());

      const store = createRunStore({
        dbPath: path.join(projectDir, "runs.db"),
      });

      const harness = createFakeAgyHarness({
        acpTurns: [
          {
            sessionId: "conv-term",
            elicitations: [
              {
                id: "elic-term",
                toolCallId: "tc-term",
                toolCallName: "ask_question",
                mode: "form",
                message: "Pick one",
                requestedSchema: SINGLE_QUESTION_SCHEMA,
              },
            ],
          },
        ],
      });

      let emitSigterm: (() => void) | null = null;

      const fake = createFakeRunHost({
        cwd: projectDir,
        env: harness.env({ PATH: process.env.PATH }),
        tty: {
          stdinIsTTY: true,
          stdoutIsTTY: true,
          isCI: false,
          promptAgentQuestions: async ({ signal }) => {
            const { promise, resolve } = Promise.withResolvers<{
              status: "cancelled";
              reason: "abort";
            }>();

            signal?.addEventListener(
              "abort",
              () => {
                resolve({ status: "cancelled", reason: "abort" });
              },
              { once: true }
            );
            emitSigterm?.();

            return await promise;
          },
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
        agy: {
          readiness: createReadyAgyReadiness(),
          transport: createAgyTurnTransport(),
        },
      });

      emitSigterm = () => {
        fake.emitSignal("SIGTERM");
      };

      try {
        const result = await executeIssue(["42"], {}, fake.host);

        expect(result.exitCode).toBe(EXIT_TERMINATED);
        const saved = store.getRun(store.listRuns()[0]?.id ?? "");
        expect(saved?.status).toBe("interrupted");
      } finally {
        harness.cleanup();
        store.close();
      }
    }
  });

  it("escalates a second Ctrl+C to forceKillSignal after a raw-TTY Ctrl+C cancel", async () => {
    const projectDir = makeTempProject(makePromptPipelineConfig());

    const store = createRunStore({
      dbPath: path.join(projectDir, "runs.db"),
    });

    let forceKillObserved = false;
    let emitSigint: (() => void) | null = null;

    const fake = createFakeRunHost({
      cwd: projectDir,
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        isCI: false,
        promptAgentQuestions: async () =>
          await Promise.resolve({ status: "cancelled", reason: "ctrl-c" }),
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
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createFakeAgyTurnTransport({
          promptTurn: async (turnOptions) => {
            const decision = await turnOptions.onAgentQuestion?.({
              message: "Clarify",
              questions: [
                {
                  index: 1,
                  prompt: "Which?",
                  selectionMode: "single",
                  options: [{ value: "a", title: "A" }],
                  allowOther: false,
                },
              ],
              precedingContext: "",
              round: 1,
              signal: turnOptions.signal ?? new AbortController().signal,
            });

            expect(decision?.kind).toBe("cancel");
            // Raw-TTY Ctrl+C counted as the first SIGINT; a single subsequent SIGINT must trip forceKillSignal.
            expect(turnOptions.signal?.aborted).toBe(true);
            expect(turnOptions.forceKillSignal?.aborted).toBe(false);
            emitSigint?.();
            forceKillObserved = turnOptions.forceKillSignal?.aborted === true;

            return {
              ok: false,
              kind: "interrupted",
              message: "`agy` prompt turn was interrupted.",
              exitCode: null,
              status: null,
              finishedReason: null,
              agyError: null,
              deniedActions: [],
              stdout: "",
              stderr: "",
              excerpt: null,
              activeExecutionMs: 10,
              humanWaitMs: 5,
            };
          },
        }).transport,
      },
    });

    emitSigint = () => {
      fake.emitSignal("SIGINT");
    };

    try {
      const result = await executeIssue(["42"], {}, fake.host);

      expect(result.exitCode).toBe(EXIT_CANCELLED);
      expect(forceKillObserved).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe("Run Context, Conversation Modes, Outcome Handlers, and Redaction", () => {
  it("keeps isolated summarization on agy -p, appends redacted <agent-questions> XML, and passes raw Other write-ins to agy acp stdin", async () => {
    const secret = "super_secret_writein_12345";
    const redactor = createSecretRedactor({ literals: [secret] });
    const { observer, calls } = createLifecycleSpy();

    const harness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-iso-1",
          elicitations: [
            {
              id: "elic-iso-1",
              toolCallId: "tc-iso-1",
              toolCallName: "ask_question",
              mode: "form",
              message: "Clarify",
              requestedSchema: TWO_QUESTIONS_SCHEMA,
              chunksBefore: [`Context mentioning ${secret}`],
            },
          ],
          finalChunks: ["Plan finished."],
        },
        {
          sessionId: "conv-iso-2",
          finalChunks: ["Implement finished."],
        },
      ],
    });

    const summaryCalls: { args: string[]; stdin: string }[] = [];

    const pipeline: IsolatedPipeline = {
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
            model: "gemini-flash",
            timeoutSeconds: 30,
          },
        },
        {
          name: "implement",
          type: "prompt",
          model: "claude-sonnet-4",
          permissions: "auto",
          timeoutSeconds: 60,
          prompt: { source: "inline", text: "Implement #{{issue.number}}" },
          addToContext: { mode: "none" },
        },
      ],
    };

    try {
      const result = await runPipeline({
        pipeline,
        issueNumber: 42,
        repo: TEST_REPO,
        auth: TEST_AUTH,
        projectRoot: harness.rootDir,
        promptSnapshot: new Map(),
        issueContext: makeIssueContext(42),
        env: harness.env(),
        redactor,
        agentQuestionPolicy: {
          mode: "attended",
          promptQuestions: makeAnswerDriver((questions) => {
            const [q1, q2] = questions;

            if (q1 === undefined || q2 === undefined) {
              return [];
            }

            return [
              {
                status: "answered",
                questionIndex: q1.index,
                selectedValues: [],
                otherText: `Use ${secret} <token>`,
              },
              {
                status: "skipped",
                questionIndex: q2.index,
              },
            ];
          }),
        },
        agyTransport: createAgyTurnTransport({
          runPrintProcess: async (args, options) => {
            summaryCalls.push({ args, stdin: options.stdin });

            return await Promise.resolve({
              interrupted: false,
              exitCode: 0,
              stdout: JSON.stringify({
                conversation_id: "conv-iso-1",
                status: "SUCCESS",
                response: "Summary of plan step.",
              }),
              stderr: "",
            });
          },
        }),
        lifecycle: observer,
      });

      expect(result.ok).toBe(true);

      // Summarization ran via agy -p with updated prompt
      expect(summaryCalls).toHaveLength(1);
      expect(summaryCalls[0]?.args).toContain("--conversation");
      expect(summaryCalls[0]?.args).toContain("conv-iso-1");
      expect(summaryCalls[0]?.stdin).toBe(HOPPER_STEP_SUMMARIZATION_PROMPT);

      // Raw write-in reached agy acp stdin verbatim
      const wireIn = harness
        .readTranscript()
        .filter((entry) => entry.kind === "wire" && entry.direction === "in");

      const elicReply = wireIn.find(
        (entry) => entry.kind === "wire" && entry.message.id === "elic-iso-1"
      );

      expect(
        elicReply?.kind === "wire" ? elicReply.message.result : null
      ).toEqual({
        action: "accept",
        content: {
          q1_other: `Use ${secret} <token>`,
        },
      });

      // Lifecycle observer payloads are redacted
      const serializedCalls = JSON.stringify(calls);
      expect(serializedCalls).not.toContain(secret);
      expect(serializedCalls).toContain("[REDACTED]");

      // Step 2 received redacted & XML-escaped <agent-questions> inside <step-context>
      const turn2PromptReq = wireIn.find(
        (entry) =>
          entry.kind === "wire" &&
          entry.turnIndex === 1 &&
          entry.message.method === "session/prompt"
      );

      const turn2PromptText = JSON.stringify(turn2PromptReq);
      expect(turn2PromptText).not.toContain(secret);
      expect(turn2PromptText).toContain("<agent-questions>");
      expect(turn2PromptText).toContain("Use [REDACTED] &lt;token&gt;");
      expect(turn2PromptText).toContain('skipped=\\"true\\"');
    } finally {
      harness.cleanup();
    }
  });

  it("populates Run Context with resolved Agent Question exchanges even when no lifecycle observer is supplied", async () => {
    const harness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-no-observer-1",
          elicitations: [
            {
              id: "elic-no-obs-1",
              toolCallId: "tc-no-obs-1",
              toolCallName: "ask_question",
              mode: "form",
              message: "Clarify auth",
              requestedSchema: SINGLE_QUESTION_SCHEMA,
            },
          ],
          finalChunks: ["Plan finished."],
        },
      ],
    });

    const pipeline: IsolatedPipeline = {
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
            model: "gemini-flash",
            timeoutSeconds: 30,
          },
        },
      ],
    };

    try {
      const result = await runPipeline({
        pipeline,
        issueNumber: 42,
        repo: TEST_REPO,
        auth: TEST_AUTH,
        projectRoot: harness.rootDir,
        promptSnapshot: new Map(),
        issueContext: makeIssueContext(42),
        env: harness.env(),
        agentQuestionPolicy: {
          mode: "attended",
          promptQuestions: makeAnswerDriver((questions) => {
            const [q1] = questions;

            return q1 === undefined
              ? []
              : [
                  {
                    status: "answered",
                    questionIndex: q1.index,
                    selectedValues: ["jwt"],
                    otherText: null,
                  },
                ];
          }),
        },
        agyTransport: createAgyTurnTransport({
          runPrintProcess: async () =>
            await Promise.resolve({
              interrupted: false,
              exitCode: 0,
              stdout: JSON.stringify({
                conversation_id: "conv-no-observer-1",
                status: "SUCCESS",
                response: "Plan summary.",
              }),
              stderr: "",
            }),
        }),
      });

      expect(result.ok).toBe(true);

      if (result.ok) {
        expect(result.runContext).toHaveLength(1);
        const [entry] = result.runContext;
        expect(entry?.type).toBe("prompt");

        if (entry?.type === "prompt") {
          expect(entry.agentQuestions).toEqual([
            {
              round: 1,
              questions: [
                {
                  prompt: "Which auth strategy should we use?",
                  answer: { status: "answered", value: "JWT" },
                },
              ],
            },
          ]);
        }
      }
    } finally {
      harness.cleanup();
    }
  });

  it("handles shared Turn 1 on a command Step prompt Outcome Handler, early session/new persistence, and unconditional model/mode on session/resume", async () => {
    const { observer, calls } = createLifecycleSpy();

    const harness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-shared-handler-turn1",
          elicitations: [
            {
              id: "elic-shared-1",
              toolCallId: "tc-shared-1",
              toolCallName: "ask_question",
              mode: "form",
              message: "Clarify fix",
              requestedSchema: SINGLE_QUESTION_SCHEMA,
            },
          ],
          finalChunks: ["Fixed test."],
        },
        {
          sessionId: "conv-shared-handler-turn1",
          resumeResetsModeToDefault: true,
          finalChunks: ["Review complete."],
        },
      ],
    });

    const pipeline: SharedPipeline = {
      conversation: "shared",
      steps: [
        {
          name: "test",
          type: "command",
          command: "bun test",
          timeoutSeconds: 30,
          addToContext: { mode: "basic" },
          onSuccess: { action: "continue" },
          onFail: {
            action: "prompt",
            model: "claude-sonnet-4",
            permissions: "accept-edits",
            timeoutSeconds: 60,
            prompt: { source: "inline", text: "Fix test" },
            maxOutputChars: 4000,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler uses `then`.
            then: { action: "continue" },
          },
        },
        {
          name: "review",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "plan",
          timeoutSeconds: 60,
          prompt: { source: "inline", text: "Review changes" },
        },
      ],
    };

    try {
      const result = await runPipeline({
        pipeline,
        issueNumber: 42,
        repo: TEST_REPO,
        auth: TEST_AUTH,
        projectRoot: harness.rootDir,
        promptSnapshot: new Map(),
        issueContext: makeIssueContext(42),
        env: harness.env(),
        agentQuestionPolicy: {
          mode: "attended",
          promptQuestions: makeAnswerDriver((questions) => {
            const [q1] = questions;

            return q1 === undefined
              ? []
              : [
                  {
                    status: "answered",
                    questionIndex: q1.index,
                    selectedValues: ["jwt"],
                    otherText: null,
                  },
                ];
          }),
        },
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 1,
            signal: null,
            stdout: "",
            stderr: "1 test failed",
          }),
        lifecycle: observer,
      });

      expect(result.ok).toBe(true);

      if (result.ok && result.conversation === "shared") {
        expect(result.sharedConversationId).toBe("conv-shared-handler-turn1");
      }

      // recordSharedConversation fired BEFORE askAgentQuestion
      const sharedIdx = calls.findIndex(
        (call) => call.method === "recordSharedConversation"
      );

      const askedIdx = calls.findIndex(
        (call) => call.method === "askAgentQuestion"
      );

      expect(sharedIdx).toBeGreaterThan(-1);
      expect(askedIdx).toBeGreaterThan(sharedIdx);

      // Turn 2 called session/resume and unconditionally applied model & mode
      const turn2WireIn = harness
        .readTranscript()
        .filter(
          (entry) =>
            entry.kind === "wire" &&
            entry.direction === "in" &&
            entry.turnIndex === 1
        );

      const methods = turn2WireIn.map((entry) =>
        entry.kind === "wire" ? entry.message.method : null
      );

      expect(methods).toContain("session/resume");
      expect(methods).toContain("session/set_model");
      expect(methods).toContain("session/set_mode");

      // Turn 2 did NOT receive duplicate <hopper-run-context> for trigger command already delivered to Turn 1
      const turn2Prompt = turn2WireIn.find(
        (entry) =>
          entry.kind === "wire" && entry.message.method === "session/prompt"
      );

      const turn2Text = JSON.stringify(turn2Prompt);
      expect(turn2Text).not.toContain("<hopper-issue");
      expect(turn2Text).not.toContain("<hopper-run-context>");
    } finally {
      harness.cleanup();
    }
  });

  it("enforces retry-loop invariants: unattended fail-fast stops without consuming retries or committing Run Context, and interruption marks both handler and parent step interrupted", async () => {
    // 1. Unattended fail-fast stops immediately after 1 command attempt, 0 Run Context entries
    {
      const harness = createFakeAgyHarness({
        acpTurns: [
          {
            sessionId: "conv-retry-unattended",
            elicitations: [
              {
                id: "elic-retry-1",
                toolCallId: "tc-retry-1",
                toolCallName: "ask_question",
                mode: "form",
                message: "Need input",
                requestedSchema: SINGLE_QUESTION_SCHEMA,
              },
            ],
          },
        ],
      });

      let commandAttempts = 0;

      try {
        const result = await runPipeline({
          pipeline: makeRetryPipeline(),
          issueNumber: 42,
          repo: TEST_REPO,
          auth: TEST_AUTH,
          projectRoot: harness.rootDir,
          promptSnapshot: new Map(),
          issueContext: makeIssueContext(42),
          env: harness.env(),
          agentQuestionPolicy: { mode: "unattended", context: "non-tty" },
          runCommandProcess: async () => {
            commandAttempts += 1;

            return await Promise.resolve({
              status: "exited",
              exitCode: 1,
              signal: null,
              stdout: "",
              stderr: "fail",
            });
          },
        });

        expect(commandAttempts).toBe(1);
        expect(result.ok).toBe(false);

        if (!result.ok && result.kind === "outcome-handler-failed") {
          expect(result.handlerAction).toBe("prompt");

          if (result.handlerAction === "prompt") {
            expect(result.failure.kind).toBe("unattended-agent-question");
          }

          expect(result.runContext).toEqual([]);
        } else {
          throw new Error(
            `Expected outcome-handler-failed, got ${result.ok ? "ok" : result.kind}`
          );
        }
      } finally {
        harness.cleanup();
      }
    }

    // 2. Interruption during prompt Outcome Handler marks both handler and parent command step interrupted
    {
      const { observer, calls } = createLifecycleSpy();

      const harness = createFakeAgyHarness({
        acpTurns: [
          {
            sessionId: "conv-retry-interrupt",
            elicitations: [
              {
                id: "elic-retry-int",
                toolCallId: "tc-retry-int",
                toolCallName: "ask_question",
                mode: "form",
                message: "Need input",
                requestedSchema: SINGLE_QUESTION_SCHEMA,
              },
            ],
          },
        ],
      });

      let commandAttempts = 0;

      try {
        const result = await runPipeline({
          pipeline: makeRetryPipeline(),
          issueNumber: 42,
          repo: TEST_REPO,
          auth: TEST_AUTH,
          projectRoot: harness.rootDir,
          promptSnapshot: new Map(),
          issueContext: makeIssueContext(42),
          env: harness.env(),
          agentQuestionPolicy: {
            mode: "attended",
            promptQuestions: async () =>
              await Promise.resolve({ status: "cancelled", reason: "ctrl-c" }),
          },
          runCommandProcess: async () => {
            commandAttempts += 1;

            return await Promise.resolve({
              status: "exited",
              exitCode: 1,
              signal: null,
              stdout: "",
              stderr: "fail",
            });
          },
          lifecycle: observer,
        });

        expect(commandAttempts).toBe(1);
        expect(result.ok).toBe(false);

        if (!result.ok) {
          expect(result.kind).toBe("interrupted");
        }

        const handlerFinished = calls.find(
          (call) => call.method === "finishOutcomeHandler"
        );

        const stepFinished = calls.find(
          (call) => call.method === "finishCommandStep"
        );

        expect(
          handlerFinished?.method === "finishOutcomeHandler" &&
            handlerFinished.input.handlerAction === "prompt" &&
            !handlerFinished.input.result.ok
            ? handlerFinished.input.result.kind
            : null
        ).toBe("interrupted");
        expect(
          stepFinished?.method === "finishCommandStep"
            ? stepFinished.input.status
            : null
        ).toBe("interrupted");
      } finally {
        harness.cleanup();
      }
    }
  });

  it('renders spinner.stop("") handoff, composable headers, and wait durations via Run Lifecycle and progressively persists waiting rounds', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hopper-aq-progress-"));
    tempDirs.push(dir);
    using store = createRunStore({ dbPath: path.join(dir, "runs.db") });

    const spinnerCalls: string[] = [];
    const lines: string[] = [];

    const spinnerFactory = (initial?: string): RunProgressSpinner => {
      spinnerCalls.push(`create:${initial ?? ""}`);

      return {
        start: (text?: string) => {
          spinnerCalls.push(`start:${text ?? ""}`);
        },
        stop: (text?: string) => {
          spinnerCalls.push(
            `stop:${text === undefined ? "<undef>" : JSON.stringify(text)}`
          );
        },
        update: (text: string) => {
          spinnerCalls.push(`update:${text}`);
        },
      };
    };

    const clockTimes = [
      // beginRun
      "2026-12-27T00:00:00.000Z",
      // startPromptStep
      "2026-12-27T00:00:00.000Z",
      // askAgentQuestion
      "2026-12-27T00:00:01.000Z",
      // resolveAgentQuestion (45s wait)
      "2026-12-27T00:00:46.000Z",
      // finishPromptStep (53s total)
      "2026-12-27T00:00:53.000Z",
    ];

    let clockIdx = 0;

    const now = (): Date => {
      const iso =
        clockTimes[Math.min(clockIdx, clockTimes.length - 1)] ??
        "2026-12-27T00:00:53.000Z";

      clockIdx += 1;

      return new Date(iso);
    };

    using session = createRunLifecycleSession({
      runStore: store,
      repo: "acme/hopper",
      projectRoot: dir,
      pipelineName: "work",
      conversation: "isolated",
      trigger: "issue",
      stdout: (line) => {
        lines.push(line);
      },
      stderr: () => {},
      stdoutIsTTY: true,
      spinnerFactory,
      now,
    });

    using lifecycle = session.beginRun({
      issueContext: makeIssueContext(42),
    });

    lifecycle.startPromptStep({
      stepName: "implement",
      visit: 2,
      model: "claude-sonnet-4",
      permissions: "auto",
      promptSource: { source: "inline" },
    });

    lifecycle.askAgentQuestion({
      round: 2,
      attended: true,
      precedingContext: "Checking schema...",
      questions: [
        {
          prompt: "Keep v1?",
          selectionMode: "single",
          options: ["Yes", "No"],
          allowOther: false,
          answer: { status: "unanswered" },
        },
      ],
    });

    // Progressive "waiting" persistence visible immediately in RunStore
    const midRun = store.getRun(lifecycle.runId ?? "");
    expect(
      midRun?.steps[0]?.detail.stepType === "prompt"
        ? midRun.steps[0].detail.agentQuestions[0]?.outcome
        : null
    ).toBe("waiting");

    lifecycle.resolveAgentQuestion({
      outcome: "answered",
      questions: [
        {
          prompt: "Keep v1?",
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

    lifecycle.finishPromptStep({
      status: "succeeded",
      humanWaitMs: 45_000,
      activeExecutionMs: 8000,
      includedPreamble: true,
      mainTurn: {
        conversationId: "conv-progress-1",
        response: "Done",
        stderr: "",
        humanWaitMs: 45_000,
        activeExecutionMs: 8000,
      },
      failure: null,
      summarization: null,
    });

    expect(spinnerCalls).toContain('stop:""');
    expect(lines).toContain("Checking schema...");
    expect(lines).toContain(
      "? implement (visit #2, round 2): Agent has a question"
    );
    expect(lines).toContain(
      "✓ implement (visit #2) (prompt · claude-sonnet-4, 53.0s, 45.0s wait)"
    );

    const saved = store.getRun(lifecycle.runId ?? "");
    expect(saved?.humanWaitMs).toBe(45_000);
  });

  it("advances attended retry loops and jump revisits with fresh round = 1 and timeoutSeconds, and omits <agent-questions> for 0-question steps, mode none, and isolated prompt Outcome Handlers", async () => {
    const { observer, calls } = createLifecycleSpy();

    const harness = createFakeAgyHarness({
      acpTurns: [
        // Visit 1 of plan (0 questions -> summarized without <agent-questions>)
        {
          sessionId: "conv-plan-v1",
          finalChunks: ["Plan v1"],
        },
        // Attempt 1 of test onFail prompt handler (asks Q round 1, answered -> retries to attempt 2)
        {
          sessionId: "conv-handler-att1",
          elicitations: [
            {
              id: "elic-h1",
              toolCallId: "tc-h1",
              toolCallName: "ask_question",
              mode: "form",
              message: "Retry guidance?",
              requestedSchema: SINGLE_QUESTION_SCHEMA,
            },
          ],
          finalChunks: ["Applied fix 1"],
        },
        // Attempt 2 of test onFail prompt handler (fresh round 1 -> jumps back to plan)
        {
          sessionId: "conv-handler-att2",
          elicitations: [
            {
              id: "elic-h2",
              toolCallId: "tc-h2",
              toolCallName: "ask_question",
              mode: "form",
              message: "Retry guidance 2?",
              requestedSchema: SINGLE_QUESTION_SCHEMA,
            },
          ],
          finalChunks: ["Applied fix 2"],
        },
        // Visit 2 of plan after jump (asks Q with fresh round = 1)
        {
          sessionId: "conv-plan-v2",
          elicitations: [
            {
              id: "elic-p2",
              toolCallId: "tc-p2",
              toolCallName: "ask_question",
              mode: "form",
              message: "Revisit question?",
              requestedSchema: SINGLE_QUESTION_SCHEMA,
            },
          ],
          finalChunks: ["Plan v2"],
        },
      ],
    });

    const pipeline: IsolatedPipeline = {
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
            model: "gemini-flash",
            timeoutSeconds: 30,
          },
        },
        {
          name: "test",
          type: "command",
          command: "bun test",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: {
            action: "prompt",
            model: "claude-sonnet-4",
            permissions: "accept-edits",
            timeoutSeconds: 60,
            prompt: { source: "inline", text: "Fix test" },
            maxOutputChars: 4000,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler uses `then`.
            then: { action: "retry", maxRetries: 1 },
          },
        },
        {
          name: "gate",
          type: "command",
          command: "bun run check",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: { action: "jump", target: "plan", maxJumps: 1 },
        },
      ],
    };

    let testCalls = 0;
    let gateCalls = 0;

    try {
      const result = await runPipeline({
        pipeline,
        issueNumber: 42,
        repo: TEST_REPO,
        auth: TEST_AUTH,
        projectRoot: harness.rootDir,
        promptSnapshot: new Map(),
        issueContext: makeIssueContext(42),
        env: harness.env(),
        agentQuestionPolicy: {
          mode: "attended",
          promptQuestions: makeAnswerDriver((questions) => {
            const [q1] = questions;

            return q1 === undefined
              ? []
              : [
                  {
                    status: "answered",
                    questionIndex: q1.index,
                    selectedValues: ["jwt"],
                    otherText: null,
                  },
                ];
          }),
        },
        agyTransport: createAgyTurnTransport({
          runPrintProcess: async () =>
            await Promise.resolve({
              interrupted: false,
              exitCode: 0,
              stdout: JSON.stringify({
                conversation_id: "conv-sum",
                status: "SUCCESS",
                response: "Plan summary",
              }),
              stderr: "",
            }),
        }),
        runCommandProcess: async (command) => {
          if (command === "bun test") {
            testCalls += 1;

            return await Promise.resolve({
              status: "exited",
              exitCode: testCalls === 1 ? 1 : 0,
              signal: null,
              stdout: "",
              stderr: testCalls === 1 ? "failed once" : "",
            });
          }

          gateCalls += 1;

          return await Promise.resolve({
            status: "exited",
            exitCode: gateCalls === 1 ? 1 : 0,
            signal: null,
            stdout: "",
            stderr: gateCalls === 1 ? "gate failed once" : "",
          });
        },
        lifecycle: observer,
      });

      expect(result.ok).toBe(true);
      // Visit 1 (fail -> retry -> pass) + visit 2 (pass) = 3 test runs.
      expect(testCalls).toBe(3);
      // Visit 1 (fail -> jump) + visit 2 (pass) = 2 gate runs.
      expect(gateCalls).toBe(2);

      // Every askAgentQuestion call in a fresh turn/attempt/visit started at round = 1
      const askedCalls = calls.filter(
        (call) => call.method === "askAgentQuestion"
      );

      expect(askedCalls.length).toBe(2);

      for (const asked of askedCalls) {
        if (asked.method === "askAgentQuestion") {
          expect(asked.input.round).toBe(1);
        }
      }

      // Run Context: Visit 1 of plan had 0 questions -> no agentQuestions;
      // isolated prompt Outcome Handler is never in Run Context;
      // Visit 2 of plan had 1 question -> agentQuestions present!
      if (result.ok) {
        const promptEntries = result.runContext.filter(
          (entry) => entry.type === "prompt"
        );

        expect(promptEntries).toHaveLength(2);
        expect(promptEntries[0]?.agentQuestions).toBeUndefined();
        expect(promptEntries[1]?.agentQuestions).toHaveLength(1);
      }
    } finally {
      harness.cleanup();
    }
  });

  it("persists conversationId and shared-conversation-established on session/new even when session/prompt later fails", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hopper-aq-early-sess-"));
    tempDirs.push(dir);
    using store = createRunStore({ dbPath: path.join(dir, "runs.db") });

    const harness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-early-fail",
          rpcErrorOnPrompt: { code: -32_000, message: "Prompt exploded" },
          exitCode: 1,
        },
      ],
    });

    using session = createRunLifecycleSession({
      runStore: store,
      repo: "acme/hopper",
      projectRoot: dir,
      pipelineName: "shared-work",
      conversation: "shared",
      trigger: "issue",
      stdout: () => {},
      stderr: () => {},
      stdoutIsTTY: false,
    });

    using lifecycle = session.beginRun({
      issueContext: makeIssueContext(42),
    });

    const pipeline: SharedPipeline = {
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
      ],
    };

    try {
      const result = await runPipeline({
        pipeline,
        issueNumber: 42,
        repo: TEST_REPO,
        auth: TEST_AUTH,
        projectRoot: dir,
        promptSnapshot: new Map(),
        issueContext: makeIssueContext(42),
        env: harness.env(),
        lifecycle,
      });

      lifecycle.complete(result);
      expect(result.ok).toBe(false);

      const saved = store.getRun(lifecycle.runId ?? "");
      expect(saved?.status).toBe("failed");
      expect(saved?.sharedConversationId).toBe("conv-early-fail");
      expect(
        saved?.steps[0]?.detail.stepType === "prompt"
          ? saved.steps[0].detail.conversationId
          : null
      ).toBe("conv-early-fail");
    } finally {
      harness.cleanup();
    }
  });
});

const makeWaitingAbortDriver =
  (onSettled?: () => void): AgentQuestionPromptDriver =>
  async ({ signal }) => {
    if (signal?.aborted !== true) {
      const { promise, resolve } = Promise.withResolvers<undefined>();

      signal?.addEventListener(
        "abort",
        () => {
          resolve(undefined);
        },
        { once: true }
      );

      await promise;
    }

    await Bun.sleep(20);
    onSettled?.();

    return { status: "cancelled", reason: "abort" };
  };

describe("Mid-turn Agent Question crash, premature end_turn, and overlap handling", () => {
  it("aborts and awaits active prompt on mid-question agy crash during a prompt Step and persists failed Run (agy-error) with interrupted question round", async () => {
    const projectDir = makeTempProject(makePromptPipelineConfig());
    using store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });

    const harness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-crash-step-1",
          elicitations: [
            {
              id: "elic-crash-step",
              requestedSchema: SINGLE_QUESTION_SCHEMA,
              crashAfterMs: 40,
              crashExitCode: 1,
              crashStderr: "fatal: agy crashed mid-question\n",
            },
          ],
        },
      ],
    });

    let promptSettled = false;

    const fake = createFakeRunHost({
      cwd: projectDir,
      env: harness.env({ PATH: process.env.PATH }),
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        isCI: false,
        promptAgentQuestions: makeWaitingAbortDriver(() => {
          promptSettled = true;
        }),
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
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const result = await executeIssue(["42"], {}, fake.host);

      expect(promptSettled).toBe(true);
      expect(result.exitCode).toBe(1);

      const saved = store.getRun(store.listRuns()[0]?.id ?? "");
      expect(saved?.status).toBe("failed");
      expect(saved?.failure?.kind).toBe("prompt-step-failed");
      expect(saved?.steps[0]?.status).toBe("failed");

      if (saved?.steps[0]?.detail.stepType === "prompt") {
        expect(saved.steps[0].detail.failure?.kind).toBe("agy-error");
        expect(saved.steps[0].detail.agentQuestions).toHaveLength(1);
        expect(saved.steps[0].detail.agentQuestions[0]?.outcome).toBe(
          "interrupted"
        );
      }

      const inboundMethods = harness
        .readTranscript()
        .filter((entry) => entry.kind === "wire" && entry.direction === "in")
        .map((entry) => (entry.kind === "wire" ? entry.message.method : null));

      expect(inboundMethods).not.toContain("session/cancel");
    } finally {
      harness.cleanup();
    }
  });

  it("aborts and awaits active prompt on mid-question agy crash during a prompt Outcome Handler and persists failed Run (agy-error) with interrupted question round", async () => {
    const config: HopperConfig = {
      version: 1,
      defaultPipeline: "work",
      workspace: { mode: "in-place" },
      flow: DEFAULT_FLOW_FILTER,
      pipelines: {
        work: makeRetryPipeline(),
      },
    };

    const projectDir = makeTempProject(config);
    using store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });

    const harness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-crash-handler-1",
          elicitations: [
            {
              id: "elic-crash-handler",
              requestedSchema: SINGLE_QUESTION_SCHEMA,
              crashAfterMs: 40,
              crashExitCode: 2,
              crashStderr: "fatal: handler crashed mid-question\n",
            },
          ],
        },
      ],
    });

    let promptSettled = false;

    const fake = createFakeRunHost({
      cwd: projectDir,
      env: harness.env({ PATH: process.env.PATH }),
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        isCI: false,
        promptAgentQuestions: makeWaitingAbortDriver(() => {
          promptSettled = true;
        }),
      },
      shell: {
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 1,
            signal: null,
            stdout: "",
            stderr: "tests failed\n",
          }),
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
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const result = await executeIssue(["42"], {}, fake.host);

      expect(promptSettled).toBe(true);
      expect(result.exitCode).toBe(1);

      const saved = store.getRun(store.listRuns()[0]?.id ?? "");
      expect(saved?.status).toBe("failed");
      expect(saved?.failure?.kind).toBe("outcome-handler-failed");
      expect(saved?.steps[0]?.status).toBe("failed");

      if (saved?.steps[0]?.detail.stepType === "command") {
        const handler = saved.steps[0].detail.attempts[0]?.outcomeHandler;
        expect(handler?.handlerAction).toBe("prompt");

        if (handler?.handlerAction === "prompt") {
          expect(handler.status).toBe("failed");
          expect(handler.failure?.kind).toBe("agy-error");
          expect(handler.agentQuestions).toHaveLength(1);
          expect(handler.agentQuestions[0]?.outcome).toBe("interrupted");
        }
      }
    } finally {
      harness.cleanup();
    }
  });

  it("aborts active prompt and fails Run as agy-error on premature session/prompt end_turn", async () => {
    const projectDir = makeTempProject(makePromptPipelineConfig());
    using store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });

    const harness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-premature-end-1",
          elicitations: [
            {
              id: "elic-premature-end",
              requestedSchema: SINGLE_QUESTION_SCHEMA,
              endTurnAfterMs: 40,
            },
          ],
        },
      ],
    });

    let promptSettled = false;

    const fake = createFakeRunHost({
      cwd: projectDir,
      env: harness.env({ PATH: process.env.PATH }),
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        isCI: false,
        promptAgentQuestions: makeWaitingAbortDriver(() => {
          promptSettled = true;
        }),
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
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const result = await executeIssue(["42"], {}, fake.host);

      expect(promptSettled).toBe(true);
      expect(result.exitCode).toBe(1);

      const saved = store.getRun(store.listRuns()[0]?.id ?? "");
      expect(saved?.status).toBe("failed");
      expect(saved?.failure?.kind).toBe("prompt-step-failed");

      if (saved?.steps[0]?.detail.stepType === "prompt") {
        expect(saved.steps[0].detail.failure?.kind).toBe("agy-error");
        expect(saved.steps[0].detail.agentQuestions).toHaveLength(1);
        expect(saved.steps[0].detail.agentQuestions[0]?.outcome).toBe(
          "interrupted"
        );
      }
    } finally {
      harness.cleanup();
    }
  });

  it("auto-declines overlapping ask_question while round 1 is active without corrupting round 1 or writing to stderr", async () => {
    const projectDir = makeTempProject(makePromptPipelineConfig());
    using store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });

    const harness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-overlap-1",
          elicitations: [
            {
              id: "elic-primary-1",
              requestedSchema: SINGLE_QUESTION_SCHEMA,
              overlappingElicitations: [
                {
                  id: "elic-overlap-in-run",
                  delayMs: 15,
                  requestedSchema: SINGLE_QUESTION_SCHEMA,
                },
              ],
            },
          ],
          finalChunks: ["Done after primary answer."],
        },
      ],
    });

    let driverCalls = 0;

    const fake = createFakeRunHost({
      cwd: projectDir,
      env: harness.env({ PATH: process.env.PATH }),
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        isCI: false,
        promptAgentQuestions: async ({ questions }) => {
          driverCalls += 1;
          await Bun.sleep(60);

          return {
            status: "completed",
            answers: questions.map((question) => ({
              status: "answered" as const,
              questionIndex: question.index,
              selectedValues: ["jwt"],
              otherText: null,
            })),
            scrollbackLines: [],
          };
        },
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
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const result = await executeIssue(["42"], {}, fake.host);

      expect(result.exitCode).toBe(0);
      expect(driverCalls).toBe(1);
      expect(fake.stderrLines).toEqual([]);

      const wireIn = harness
        .readTranscript()
        .filter((entry) => entry.kind === "wire" && entry.direction === "in")
        .map((entry) => (entry.kind === "wire" ? entry.message : null));

      expect(
        wireIn.find((msg) => msg?.id === "elic-overlap-in-run")?.result
      ).toEqual({ action: "decline" });

      const saved = store.getRun(store.listRuns()[0]?.id ?? "");
      expect(saved?.status).toBe("succeeded");

      if (saved?.steps[0]?.detail.stepType === "prompt") {
        expect(saved.steps[0].detail.agentQuestions).toHaveLength(1);
        expect(saved.steps[0].detail.agentQuestions[0]?.outcome).toBe(
          "answered"
        );
      }
    } finally {
      harness.cleanup();
    }
  });
});
