import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { promptAgentQuestions } from "../../core/src/agent-question-prompt.ts";
import type { AgyReadiness } from "../../core/src/agy-readiness.ts";
import { createAgyTurnTransport } from "../../core/src/agy-turn-transport.ts";
import type { AgentQuestionAnswer } from "../../core/src/agy-turn-transport.ts";
import type { OpenRepositoryIssue } from "../../core/src/flow-filter.ts";
import { executeFlow } from "../../core/src/flow.ts";
import type { GitHubIssueContext } from "../../core/src/github-issue-preamble.ts";
import { HOPPER_CONFIG_FILENAME } from "../../core/src/hopper-config-schema.ts";
import type { HopperConfig } from "../../core/src/hopper-config-schema.ts";
import { executeIssue } from "../../core/src/issue.ts";
import type { AgentQuestionPromptDriver } from "../../core/src/pipeline-runner.ts";
import { createRunStore } from "../../core/src/run-store.ts";
import type { RunWithSteps } from "../../core/src/run-store.ts";
import { executeRunsShow } from "../../core/src/runs.ts";
import { createFakeAgyHarness } from "../../core/src/testing/fake-agy-harness.ts";
import type { FakeAgyJsonObject } from "../../core/src/testing/fake-agy-harness.ts";
import { createFakeAgyReadiness } from "../../core/src/testing/fake-agy-readiness.ts";
import { createFakeRunHost } from "../../core/src/testing/fake-run-host.ts";
import {
  buildAccordionRows,
  buildAllExpandedNodes,
  buildDefaultExpandedNodes,
  buildDetailDisplayLines,
} from "./runs-tui/accordion.ts";
import {
  formatDetailHeaderMetaLine,
  formatPreviewMetadataLine,
} from "./runs-tui/layout.ts";
import {
  DEFAULT_E2E_FLOW_FILTER,
  getInboundWireMessages,
  isDeclineWireResult,
} from "./testing/pty-e2e-harness.ts";

const tempDirs: string[] = [];

const DEFAULT_FLOW_FILTER = DEFAULT_E2E_FLOW_FILTER;

const makeTempProject = (config: HopperConfig): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hopper-aq-e2e-"));
  tempDirs.push(dir);

  writeFileSync(
    path.join(dir, HOPPER_CONFIG_FILENAME),
    JSON.stringify(config, null, 2),
    "utf-8"
  );

  return dir;
};

const makeIssueContext = (issueNumber = 154): GitHubIssueContext => ({
  issue: {
    number: issueNumber,
    url: `https://github.com/acme/hopper/issues/${issueNumber}`,
    title: `Agent Questions E2E #${issueNumber}`,
    state: "OPEN",
    issueType: "Feature",
    subIssuesSummary: { total: 0 },
    issueDependenciesSummary: { blockedBy: 0 },
    openPullRequestCount: 0,
    labels: ["ready-for-agent"],
    body: "Exercise Agent Questions end to end.",
    comments: [],
  },
  parent: null,
});

const makeOpenIssue = (issueNumber: number): OpenRepositoryIssue => ({
  number: issueNumber,
  url: `https://github.com/acme/hopper/issues/${issueNumber}`,
  title: `Agent Questions E2E #${issueNumber}`,
  labels: ["ready-for-agent"],
  issueType: "Feature",
  subIssuesSummary: { total: 0 },
  issueDependenciesSummary: { blockedBy: 0 },
  openPullRequestCount: 0,
});

const createReadyAgyReadiness = (): AgyReadiness =>
  createFakeAgyReadiness({
    discoverModels: {
      ok: true,
      models: [
        { slug: "claude-sonnet-4", label: "Claude Sonnet 4" },
        { slug: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen Low" },
      ],
      slugs: new Set(["claude-sonnet-4", "gemini-4-hydrogen-low"]),
    },
  }).readiness;

const makeSingleSelectSchema = (
  prompt: string,
  options: readonly { const: string; title: string }[],
  allowOther = false
): FakeAgyJsonObject => {
  const q1 = {
    type: "string",
    title: prompt,
    oneOf: options.map((opt) => ({ const: opt.const, title: opt.title })),
  };

  if (allowOther) {
    return {
      type: "object",
      properties: {
        q1,
        q1_other: {
          type: "string",
          title: "Custom answer",
        },
      },
    };
  }

  return {
    type: "object",
    properties: { q1 },
  };
};

interface InspectRunShowResult {
  plainText: string;
  jsonText: string;
  saved: RunWithSteps;
}

const inspectRunShow = (
  store: ReturnType<typeof createRunStore>,
  runId: string
): InspectRunShowResult => {
  const plainLines: string[] = [];

  const plainResult = executeRunsShow([runId], {
    runStore: store,
    stdoutIsTTY: false,
    stdout: (line) => {
      plainLines.push(line);
    },
    stderr: () => {},
  });

  expect(plainResult.exitCode).toBe(0);

  const jsonLines: string[] = [];

  const jsonResult = executeRunsShow([runId], {
    formatExplicit: true,
    runStore: store,
    stdoutIsTTY: false,
    stdout: (line) => {
      jsonLines.push(line);
    },
    stderr: () => {},
  });

  expect(jsonResult.exitCode).toBe(0);

  const saved = store.getRun(runId);
  expect(saved).not.toBeNull();

  if (saved === null) {
    throw new Error(`Expected run ${runId} to exist in RunStore`);
  }

  expect(JSON.parse(jsonLines.join("\n"))).toEqual(saved);

  return {
    plainText: plainLines.join("\n"),
    jsonText: jsonLines.join("\n"),
    saved,
  };
};

const assertMidPromptSnapshots = (
  round1: RunWithSteps,
  round2: RunWithSteps
): void => {
  const snap1Step = round1.steps[0]?.detail;
  expect(snap1Step?.stepType).toBe("prompt");

  if (snap1Step?.stepType === "prompt") {
    expect(snap1Step.agentQuestions).toHaveLength(1);
    expect(snap1Step.agentQuestions[0]?.outcome).toBe("waiting");
    expect(snap1Step.agentQuestions[0]?.questions[0]?.answer).toEqual({
      status: "unanswered",
    });
  }

  expect(round2.humanWaitMs).toBeGreaterThan(0);

  const snap2Step = round2.steps[0]?.detail;

  if (snap2Step?.stepType === "prompt") {
    expect(snap2Step.agentQuestions).toHaveLength(2);
    expect(snap2Step.agentQuestions[0]?.outcome).toBe("answered");
    expect(snap2Step.agentQuestions[1]?.outcome).toBe("waiting");
  }
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();

    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Agent Questions cross-layer in-process E2E", () => {
  test("covers attended single-select, multi-select, Other write-in, partial skip, whole-batch decline, mid-prompt waiting persistence, runs show, and OpenTUI helpers", async () => {
    const config: HopperConfig = {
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
    };

    const projectDir = makeTempProject(config);
    const store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });
    const liveLines: string[] = [];

    const harness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-matrix-1",
          elicitations: [
            {
              id: "elic-1",
              chunksBefore: ["Analyzing requirements before asking."],
              requestedSchema: {
                type: "object",
                properties: {
                  q1: {
                    type: "string",
                    title: "Which auth strategy?",
                    oneOf: [
                      { const: "jwt", title: "JWT" },
                      { const: "session", title: "Session" },
                    ],
                  },
                  q2: {
                    type: "array",
                    title: "Which targets to enable?",
                    items: {
                      anyOf: [
                        { const: "web", title: "Web" },
                        { const: "cli", title: "CLI" },
                      ],
                    },
                  },
                  q2_other: {
                    type: "string",
                    title: "Other targets",
                  },
                  q3: {
                    type: "string",
                    title: "Custom prefix?",
                    oneOf: [{ const: "default", title: "Default" }],
                  },
                  q3_other: {
                    type: "string",
                    title: "Custom prefix value",
                  },
                  q4: {
                    type: "string",
                    title: "Optional telemetry?",
                    oneOf: [{ const: "yes", title: "Yes" }],
                  },
                },
              },
            },
            {
              id: "elic-2",
              chunksBefore: ["One optional follow-up check."],
              requestedSchema: makeSingleSelectSchema("Add extra banner?", [
                { const: "yes", title: "Yes" },
                { const: "no", title: "No" },
              ]),
            },
          ],
          finalChunks: ["Implementation finished."],
        },
      ],
    });

    const capturedSnapshots: RunWithSteps[] = [];

    let promptInvocation = 0;

    const promptDriver: AgentQuestionPromptDriver = async ({ questions }) => {
      promptInvocation += 1;
      const runId = store.listRuns()[0]?.id ?? "";

      if (promptInvocation === 1) {
        const round1Snap = store.getRun(runId);

        if (round1Snap !== null) {
          capturedSnapshots.push(round1Snap);
        }

        await Bun.sleep(25);

        const [q1, q2, q3, q4] = questions;

        if (
          q1 === undefined ||
          q2 === undefined ||
          q3 === undefined ||
          q4 === undefined
        ) {
          throw new Error("Expected 4 questions in round 1");
        }

        const answers: AgentQuestionAnswer[] = [
          {
            status: "answered",
            questionIndex: q1.index,
            selectedValues: ["jwt"],
            otherText: null,
          },
          {
            status: "answered",
            questionIndex: q2.index,
            selectedValues: ["web", "cli"],
            otherText: "mobile",
          },
          {
            status: "answered",
            questionIndex: q3.index,
            selectedValues: [],
            otherText: "api-v2",
          },
          {
            status: "skipped",
            questionIndex: q4.index,
          },
        ];

        return {
          status: "completed",
          answers,
          scrollbackLines: [
            "  Q1: Which auth strategy? -> JWT",
            "  Q2: Which targets to enable? -> Web, CLI, mobile",
            "  Q3: Custom prefix? -> api-v2",
            "  Q4: Optional telemetry? -> (skipped)",
          ],
        };
      }

      // While Round 2 is open, verify Round 1 is already durably persisted as answered
      // and Round 2 is persisted as waiting.
      const round2Snap = store.getRun(runId);

      if (round2Snap !== null) {
        capturedSnapshots.push(round2Snap);
      }

      await Bun.sleep(25);

      const answers: AgentQuestionAnswer[] = questions.map((question) => ({
        status: "skipped",
        questionIndex: question.index,
      }));

      return {
        status: "completed",
        answers,
        scrollbackLines: ["  Q1: Add extra banner? -> (skipped)"],
      };
    };

    const fake = createFakeRunHost({
      cwd: projectDir,
      env: harness.env(),
      clock: { now: () => new Date() },
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        isCI: false,
        promptAgentQuestions: promptDriver,
        stdout: (line) => {
          liveLines.push(line);
        },
      },
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const result = await executeIssue(["154"], {}, fake.host);

      expect(result.exitCode).toBe(0);

      // 1-2. Mid-prompt waiting persistence & Round 1 crash survival
      const [round1Snap, round2Snap] = capturedSnapshots;
      expect(round1Snap).toBeDefined();
      expect(round2Snap).toBeDefined();

      if (round1Snap !== undefined && round2Snap !== undefined) {
        assertMidPromptSnapshots(round1Snap, round2Snap);
      }

      // 3. Wire transcript verification: partial-batch omit on round 1, decline on round 2
      const inbound = getInboundWireMessages(harness.readTranscript(), 0);
      const elic1Reply = inbound.find((entry) => entry.message.id === "elic-1");
      const elic2Reply = inbound.find((entry) => entry.message.id === "elic-2");

      expect(elic1Reply?.message.result).toEqual({
        action: "accept",
        content: {
          q1: "jwt",
          q2: ["web", "cli"],
          q2_other: "mobile",
          q3_other: "api-v2",
        },
      });
      expect(elic2Reply?.message.result).toEqual({ action: "decline" });

      // 4. Live progress assertions
      const liveText = liveLines.join("\n");
      expect(liveText).toContain("Analyzing requirements before asking.");
      expect(liveText).toContain("? implement: Agent has 4 questions");
      expect(liveText).toContain("? implement (round 2): Agent has a question");
      expect(liveText).toContain("wait)");

      // 5. RunStore + runs show (plain & JSON)
      const runId = store.listRuns()[0]?.id ?? "";
      const { plainText, saved } = inspectRunShow(store, runId);

      expect(saved.status).toBe("succeeded");
      expect(saved.humanWaitMs).toBeGreaterThan(0);
      expect(plainText).toContain("Agent Questions:");
      expect(plainText).toContain("Round 1 (answered,");
      expect(plainText).toContain("Round 2 (declined,");
      expect(plainText).toContain("Answer: JWT");
      expect(plainText).toContain("Answer: Web, CLI, Other: mobile");
      expect(plainText).toContain("Answer: Other: api-v2");
      expect(plainText).toContain("Answer: (skipped)");

      // 6. OpenTUI pure helpers
      const previewLine = formatPreviewMetadataLine(saved);
      expect(previewLine).toContain("wait=");

      const headerMeta = formatDetailHeaderMetaLine(saved);
      expect(headerMeta).toContain("wait)");

      const allExpanded = buildAllExpandedNodes(saved);
      expect(allExpanded.has("step:1:questions")).toBe(true);

      const rows = buildAccordionRows(saved, allExpanded);
      const questionsRow = rows.find((row) => row.id === "step:1:questions");
      expect(questionsRow).toBeDefined();
      expect(questionsRow?.bodyText).toContain("Which auth strategy?");
      expect(questionsRow?.bodyText).toContain("Round 2 (declined");

      const displayLines = buildDetailDisplayLines(rows, 120);
      expect(
        displayLines.some((line) => line.text.includes("Agent Questions"))
      ).toBe(true);
    } finally {
      harness.cleanup();
      store.close();
    }
  });

  test("preserves resolved prior rounds when a later round is interrupted and auto-expands :questions in OpenTUI", async () => {
    const config: HopperConfig = {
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
    };

    const projectDir = makeTempProject(config);
    const store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });

    const harness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-crash-survival",
          elicitations: [
            {
              id: "elic-1",
              requestedSchema: makeSingleSelectSchema("Keep legacy path?", [
                { const: "yes", title: "Yes" },
                { const: "no", title: "No" },
              ]),
            },
            {
              id: "elic-2",
              requestedSchema: makeSingleSelectSchema("Proceed with deploy?", [
                { const: "yes", title: "Yes" },
                { const: "no", title: "No" },
              ]),
            },
          ],
        },
      ],
    });

    let callCount = 0;

    const promptDriver: AgentQuestionPromptDriver = async ({ questions }) => {
      callCount += 1;

      if (callCount === 1) {
        await Bun.sleep(15);
        const [q1] = questions;

        if (q1 === undefined) {
          throw new Error("Expected question in round 1");
        }

        const answers: AgentQuestionAnswer[] = [
          {
            status: "answered",
            questionIndex: q1.index,
            selectedValues: ["no"],
            otherText: null,
          },
        ];

        return {
          status: "completed",
          answers,
          scrollbackLines: ["  Q1: Keep legacy path? -> No"],
        };
      }

      await Bun.sleep(15);

      return { status: "cancelled", reason: "ctrl-c" };
    };

    const fake = createFakeRunHost({
      cwd: projectDir,
      env: harness.env(),
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        isCI: false,
        promptAgentQuestions: promptDriver,
      },
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const result = await executeIssue(["154"], {}, fake.host);

      expect(result.exitCode).toBe(130);

      const runId = store.listRuns()[0]?.id ?? "";
      const { saved } = inspectRunShow(store, runId);

      expect(saved.status).toBe("interrupted");
      expect(saved.steps[0]?.detail.stepType).toBe("prompt");

      if (saved.steps[0]?.detail.stepType === "prompt") {
        expect(saved.steps[0].detail.agentQuestions).toHaveLength(2);
        expect(saved.steps[0].detail.agentQuestions[0]?.outcome).toBe(
          "answered"
        );
        expect(saved.steps[0].detail.agentQuestions[1]?.outcome).toBe(
          "interrupted"
        );
      }

      const defaultExpanded = buildDefaultExpandedNodes(saved);
      expect(defaultExpanded.has("step:1:questions")).toBe(true);
    } finally {
      harness.cleanup();
      store.close();
    }
  });

  test("fails fast unattended on non-TTY and CI=1 via session/cancel with remediation and OpenTUI auto-expansion", async () => {
    const config: HopperConfig = {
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
    };

    interface UnattendedTestCase {
      label: string;
      stdinIsTTY: boolean;
      stdoutIsTTY: boolean;
      extraEnv: Record<string, string>;
    }

    const cases: UnattendedTestCase[] = [
      {
        label: "non-tty",
        stdinIsTTY: false,
        stdoutIsTTY: false,
        extraEnv: {},
      },
      {
        label: "ci",
        stdinIsTTY: true,
        stdoutIsTTY: true,
        extraEnv: { CI: "1" },
      },
    ];

    for (const testCase of cases) {
      const projectDir = makeTempProject(config);

      const store = createRunStore({
        dbPath: path.join(projectDir, "runs.db"),
      });

      const liveLines: string[] = [];

      const harness = createFakeAgyHarness({
        acpTurns: [
          {
            sessionId: `conv-unattended-${testCase.label}`,
            elicitations: [
              {
                id: "elic-unattended",
                requestedSchema: makeSingleSelectSchema(
                  "Which database engine?",
                  [
                    { const: "sqlite", title: "SQLite" },
                    { const: "postgres", title: "Postgres" },
                  ]
                ),
              },
            ],
          },
        ],
      });

      const fake = createFakeRunHost({
        cwd: projectDir,
        env: { ...harness.env(), ...testCase.extraEnv },
        tty: {
          stdinIsTTY: testCase.stdinIsTTY,
          stdoutIsTTY: testCase.stdoutIsTTY,
          stdout: (line) => {
            liveLines.push(line);
          },
        },
        store: { kind: "borrowed", store },
        github: {
          detectOriginRepo: async () =>
            await Promise.resolve({ owner: "acme", repo: "hopper" }),
          resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
          fetchIssueContext: async () =>
            await Promise.resolve({ ok: true, context: makeIssueContext() }),
        },
        agy: {
          readiness: createReadyAgyReadiness(),
          transport: createAgyTurnTransport(),
        },
      });

      try {
        // oxlint-disable-next-line no-await-in-loop -- Run each unattended environment scenario sequentially with isolated RunStore.
        const result = await executeIssue(["154"], {}, fake.host);

        expect(result.exitCode).toBe(1);

        const inbound = getInboundWireMessages(harness.readTranscript(), 0);
        expect(
          inbound.some((entry) => entry.message.method === "session/cancel")
        ).toBe(true);
        expect(inbound.some((entry) => isDeclineWireResult(entry))).toBe(false);

        const liveOutput = liveLines.join("\n");
        expect(liveOutput).toContain("hopper issue 154");
        expect(liveOutput).toContain("Which database engine?");

        const runId = store.listRuns()[0]?.id ?? "";
        const { plainText, saved } = inspectRunShow(store, runId);

        expect(saved.status).toBe("failed");
        expect(saved.steps[0]?.detail.stepType).toBe("prompt");

        if (saved.steps[0]?.detail.stepType === "prompt") {
          expect(saved.steps[0].detail.failure?.kind).toBe(
            "unattended-agent-question"
          );
          expect(saved.steps[0].detail.agentQuestions[0]?.outcome).toBe(
            "unattended-rejected"
          );
        }

        expect(plainText).toContain("Failure (unattended-agent-question):");
        expect(plainText).toContain("Round 1 (unattended-rejected):");

        const defaultExpanded = buildDefaultExpandedNodes(saved);
        expect(defaultExpanded.has("step:1:questions")).toBe(true);
        expect(defaultExpanded.has("step:1:failure")).toBe(true);
      } finally {
        harness.cleanup();
        store.close();
      }
    }
  });

  test("pauses timeoutSeconds during human wait and enforces active timeout after resume", async () => {
    const config: HopperConfig = {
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
              timeoutSeconds: 1,
              prompt: { source: "inline", text: "Implement #{{issue.number}}" },
              addToContext: { mode: "none" },
            },
          ],
        },
      },
    };

    // Case A: Human wait (1.15s) exceeds timeoutSeconds (1s), but timer pauses so turn succeeds.
    const projectDirA = makeTempProject(config);

    const storeA = createRunStore({
      dbPath: path.join(projectDirA, "runs.db"),
    });

    const harnessA = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-pause-ok",
          elicitations: [
            {
              id: "elic-pause",
              requestedSchema: makeSingleSelectSchema("Pick mode?", [
                { const: "fast", title: "Fast" },
              ]),
            },
          ],
          finalChunks: ["Done after human wait."],
        },
      ],
    });

    const fakeA = createFakeRunHost({
      cwd: projectDirA,
      env: harnessA.env(),
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        isCI: false,
        promptAgentQuestions: async ({ questions }) => {
          await Bun.sleep(1150);
          const [q1] = questions;

          if (q1 === undefined) {
            throw new Error("Expected question");
          }

          const answers: AgentQuestionAnswer[] = [
            {
              status: "answered",
              questionIndex: q1.index,
              selectedValues: ["fast"],
              otherText: null,
            },
          ];

          return {
            status: "completed",
            answers,
            scrollbackLines: ["  Q1: Pick mode? -> Fast"],
          };
        },
      },
      store: { kind: "borrowed", store: storeA },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const resultA = await executeIssue(["154"], {}, fakeA.host);

      expect(resultA.exitCode).toBe(0);

      const savedA = storeA.getRun(storeA.listRuns()[0]?.id ?? "");
      expect(savedA?.status).toBe("succeeded");
      expect(savedA?.humanWaitMs).toBeGreaterThanOrEqual(1000);
    } finally {
      harnessA.cleanup();
      storeA.close();
    }

    // Case B: Active execution exceeds timeoutSeconds (1s) after prompt resumes -> timeout failure.
    const projectDirB = makeTempProject(config);

    const storeB = createRunStore({
      dbPath: path.join(projectDirB, "runs.db"),
    });

    const harnessB = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-pause-timeout",
          elicitations: [
            {
              id: "elic-timeout",
              requestedSchema: makeSingleSelectSchema("Pick mode?", [
                { const: "slow", title: "Slow" },
              ]),
            },
          ],
          delayBeforeFinalMs: 2500,
        },
      ],
    });

    const fakeB = createFakeRunHost({
      cwd: projectDirB,
      env: harnessB.env(),
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        isCI: false,
        promptAgentQuestions: async ({ questions }) => {
          await Bun.sleep(20);
          const [q1] = questions;

          if (q1 === undefined) {
            throw new Error("Expected question");
          }

          const answers: AgentQuestionAnswer[] = [
            {
              status: "answered",
              questionIndex: q1.index,
              selectedValues: ["slow"],
              otherText: null,
            },
          ];

          return {
            status: "completed",
            answers,
            scrollbackLines: ["  Q1: Pick mode? -> Slow"],
          };
        },
      },
      store: { kind: "borrowed", store: storeB },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const resultB = await executeIssue(["154"], {}, fakeB.host);

      expect(resultB.exitCode).toBe(1);

      const savedB = storeB.getRun(storeB.listRuns()[0]?.id ?? "");
      expect(savedB?.status).toBe("failed");

      if (savedB?.steps[0]?.detail.stepType === "prompt") {
        expect(savedB.steps[0].detail.failure?.kind).toBe("timeout");
      }
    } finally {
      harnessB.cleanup();
      storeB.close();
    }
  });

  test("forwards <agent-questions> Run Context with agy -p summarization in isolated mode and resumes session in shared mode", async () => {
    // 1. Isolated mode with summarization + <agent-questions> forwarded to Step 2
    const isolatedConfig: HopperConfig = {
      version: 1,
      defaultPipeline: "work",
      workspace: { mode: "in-place" },
      flow: DEFAULT_FLOW_FILTER,
      pipelines: {
        work: {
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
                model: "gemini-4-hydrogen-low",
                timeoutSeconds: 30,
              },
            },
            {
              name: "implement",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "accept-edits",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Implement plan" },
              addToContext: { mode: "none" },
            },
          ],
        },
      },
    };

    const isolatedDir = makeTempProject(isolatedConfig);

    const isolatedStore = createRunStore({
      dbPath: path.join(isolatedDir, "runs.db"),
    });

    const isolatedHarness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-iso-plan",
          elicitations: [
            {
              id: "elic-iso",
              requestedSchema: makeSingleSelectSchema("Use strict schema?", [
                { const: "strict", title: "Strict" },
                { const: "loose", title: "Loose" },
              ]),
            },
          ],
          finalChunks: ["Plan created."],
        },
        {
          sessionId: "conv-iso-impl",
          finalChunks: ["Implemented strict schema."],
        },
      ],
      printTurns: [
        {
          conversationId: "conv-iso-plan",
          response: "User chose strict schema during planning.",
        },
      ],
    });

    const isolatedFake = createFakeRunHost({
      cwd: isolatedDir,
      env: isolatedHarness.env(),
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        isCI: false,
        promptAgentQuestions: async ({ questions }) => {
          const [q1] = questions;

          if (q1 === undefined) {
            throw new Error("Expected question");
          }

          const answers: AgentQuestionAnswer[] = [
            {
              status: "answered",
              questionIndex: q1.index,
              selectedValues: ["strict"],
              otherText: null,
            },
          ];

          return await Promise.resolve({
            status: "completed",
            answers,
            scrollbackLines: ["  Q1: Use strict schema? -> Strict"],
          });
        },
      },
      store: { kind: "borrowed", store: isolatedStore },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const result = await executeIssue(["154"], {}, isolatedFake.host);

      expect(result.exitCode).toBe(0);

      const transcript = isolatedHarness.readTranscript();

      const printInvocation = transcript.find(
        (entry) => entry.kind === "invocation" && entry.mode === "print"
      );

      expect(printInvocation).toBeDefined();

      if (
        printInvocation?.kind === "invocation" &&
        printInvocation.mode === "print"
      ) {
        expect(printInvocation.args).toContain("--conversation");
        expect(printInvocation.args).toContain("conv-iso-plan");
        expect(printInvocation.args).toContain("--disable-slash-commands");
      }

      const step2PromptMsg = getInboundWireMessages(transcript, 1).find(
        (entry) => entry.message.method === "session/prompt"
      );

      const step2PromptJson = JSON.stringify(step2PromptMsg?.message ?? {});
      expect(step2PromptJson).toContain("<agent-questions>");
      expect(step2PromptJson).toContain("Use strict schema?");
      expect(step2PromptJson).toContain("strict");
      expect(step2PromptJson).toContain(
        "User chose strict schema during planning."
      );
    } finally {
      isolatedHarness.cleanup();
      isolatedStore.close();
    }

    // 2. Shared mode: Turn 1 establishes shared conversation; Turn 2 resumes via session/resume
    const sharedConfig: HopperConfig = {
      version: 1,
      defaultPipeline: "shared-work",
      workspace: { mode: "in-place" },
      flow: DEFAULT_FLOW_FILTER,
      pipelines: {
        "shared-work": {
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
              name: "implement",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "accept-edits",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Implement now" },
            },
          ],
        },
      },
    };

    const sharedDir = makeTempProject(sharedConfig);

    const sharedStore = createRunStore({
      dbPath: path.join(sharedDir, "runs.db"),
    });

    const sharedHarness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-shared-root",
          elicitations: [
            {
              id: "elic-shared",
              requestedSchema: makeSingleSelectSchema("Shared choice?", [
                { const: "alpha", title: "Alpha" },
              ]),
            },
          ],
          finalChunks: ["Shared plan ready."],
        },
        {
          sessionId: "conv-shared-root",
          resumeResetsModeToDefault: true,
          finalChunks: ["Shared implementation complete."],
        },
      ],
    });

    const sharedFake = createFakeRunHost({
      cwd: sharedDir,
      env: sharedHarness.env(),
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        isCI: false,
        promptAgentQuestions: async ({ questions }) => {
          const [q1] = questions;

          if (q1 === undefined) {
            throw new Error("Expected question");
          }

          const answers: AgentQuestionAnswer[] = [
            {
              status: "answered",
              questionIndex: q1.index,
              selectedValues: ["alpha"],
              otherText: null,
            },
          ];

          return await Promise.resolve({
            status: "completed",
            answers,
            scrollbackLines: ["  Q1: Shared choice? -> Alpha"],
          });
        },
      },
      store: { kind: "borrowed", store: sharedStore },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const result = await executeIssue(["154"], {}, sharedFake.host);

      expect(result.exitCode).toBe(0);

      const turn2Inbound = getInboundWireMessages(
        sharedHarness.readTranscript(),
        1
      );

      expect(
        turn2Inbound.some((entry) => entry.message.method === "session/resume")
      ).toBe(true);
      expect(
        turn2Inbound.some(
          (entry) => entry.message.method === "session/set_mode"
        )
      ).toBe(true);

      const savedShared = sharedStore.getRun(
        sharedStore.listRuns()[0]?.id ?? ""
      );

      expect(savedShared?.sharedConversationId).toBe("conv-shared-root");
    } finally {
      sharedHarness.cleanup();
      sharedStore.close();
    }
  });

  test("handles Outcome Handler retries and jump revisits with Depth 3 OpenTUI :handler:questions node", async () => {
    const config: HopperConfig = {
      version: 1,
      defaultPipeline: "retry-and-jump",
      workspace: { mode: "in-place" },
      flow: DEFAULT_FLOW_FILTER,
      pipelines: {
        "retry-and-jump": {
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
            {
              name: "verify",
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
                prompt: { source: "inline", text: "Fix test failure" },
                maxOutputChars: 4000,
                // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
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
              onFail: {
                action: "jump",
                target: "implement",
                maxJumps: 1,
              },
            },
          ],
        },
      },
    };

    const projectDir = makeTempProject(config);
    const store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });
    const liveLines: string[] = [];

    const harness = createFakeAgyHarness({
      acpTurns: [
        // Turn 0: implement visit #1
        {
          sessionId: "conv-impl-v1",
          finalChunks: ["First pass complete."],
        },
        // Turn 1: verify onFail prompt handler (attempt 1/2) asks a question
        {
          sessionId: "conv-handler-att1",
          elicitations: [
            {
              id: "elic-handler",
              requestedSchema: makeSingleSelectSchema("Update snapshot?", [
                { const: "yes", title: "Yes" },
              ]),
            },
          ],
          finalChunks: ["Snapshot updated."],
        },
        // Turn 2: implement visit #2 (after gate jump) asks a question with fresh round 1
        {
          sessionId: "conv-impl-v2",
          elicitations: [
            {
              id: "elic-jump",
              requestedSchema: makeSingleSelectSchema("Apply lint fix?", [
                { const: "apply", title: "Apply" },
              ]),
            },
          ],
          finalChunks: ["Lint fixed on visit #2."],
        },
      ],
    });

    let verifyRuns = 0;
    let gateRuns = 0;

    const fake = createFakeRunHost({
      cwd: projectDir,
      env: harness.env(),
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        isCI: false,
        promptAgentQuestions: async ({ questions }) => {
          await Bun.sleep(15);
          const [q1] = questions;

          if (q1 === undefined) {
            throw new Error("Expected question");
          }

          const firstOpt = q1.options[0]?.value ?? "yes";

          const answers: AgentQuestionAnswer[] = [
            {
              status: "answered",
              questionIndex: q1.index,
              selectedValues: [firstOpt],
              otherText: null,
            },
          ];

          return {
            status: "completed",
            answers,
            scrollbackLines: [`  Q1: ${q1.prompt} -> ${firstOpt}`],
          };
        },
        stdout: (line) => {
          liveLines.push(line);
        },
      },
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
      shell: {
        runCommandProcess: async (command) => {
          if (command === "bun test") {
            verifyRuns += 1;

            // Fail only on first attempt of first visit; succeed thereafter.
            if (verifyRuns === 1) {
              return await Promise.resolve({
                status: "exited",
                exitCode: 1,
                signal: null,
                stdout: "",
                stderr: "snapshot mismatch",
              });
            }

            return await Promise.resolve({
              status: "exited",
              exitCode: 0,
              signal: null,
              stdout: "tests passed",
              stderr: "",
            });
          }

          gateRuns += 1;

          // Fail first gate visit to trigger jump back to implement (visit #2).
          if (gateRuns === 1) {
            return await Promise.resolve({
              status: "exited",
              exitCode: 1,
              signal: null,
              stdout: "",
              stderr: "lint error",
            });
          }

          return await Promise.resolve({
            status: "exited",
            exitCode: 0,
            signal: null,
            stdout: "lint clean",
            stderr: "",
          });
        },
      },
    });

    try {
      const result = await executeIssue(["154"], {}, fake.host);

      expect(result.exitCode).toBe(0);

      const liveOutput = liveLines.join("\n");
      expect(liveOutput).toContain(
        "? verify › onFail (attempt 1/2): Agent has a question"
      );
      expect(liveOutput).toContain(
        "? implement (visit #2): Agent has a question"
      );

      const runId = store.listRuns()[0]?.id ?? "";
      const { saved } = inspectRunShow(store, runId);

      expect(saved.status).toBe("succeeded");

      // OpenTUI Depth 3 :handler:questions node for verify (step sequence 2, attempt 1)
      const allExpanded = buildAllExpandedNodes(saved);
      expect(allExpanded.has("step:2:att:1:handler:questions")).toBe(true);
      expect(allExpanded.has("step:4:questions")).toBe(true);

      const rows = buildAccordionRows(saved, allExpanded);

      const handlerQuestionsRow = rows.find(
        (row) => row.id === "step:2:att:1:handler:questions"
      );

      expect(handlerQuestionsRow?.depth).toBe(3);
      expect(handlerQuestionsRow?.bodyText).toContain("Update snapshot?");
    } finally {
      harness.cleanup();
      store.close();
    }
  });

  test("continues to next issue under hopper flow --continue-on-error when an earlier issue fails unattended Agent Question", async () => {
    const config: HopperConfig = {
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
    };

    const projectDir = makeTempProject(config);
    const store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });
    const liveLines: string[] = [];

    const harness = createFakeAgyHarness({
      acpTurns: [
        // Issue #101 asks a question -> fails fast unattended
        {
          sessionId: "conv-flow-101",
          elicitations: [
            {
              id: "elic-flow-101",
              requestedSchema: makeSingleSelectSchema("Clarify API shape?", [
                { const: "rest", title: "REST" },
              ]),
            },
          ],
        },
        // Issue #102 completes without asking
        {
          sessionId: "conv-flow-102",
          finalChunks: ["Completed issue 102."],
        },
      ],
    });

    const fake = createFakeRunHost({
      cwd: projectDir,
      env: harness.env(),
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        stdout: (line) => {
          liveLines.push(line);
        },
      },
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchOpenIssues: async () =>
          await Promise.resolve({
            ok: true,
            issues: [makeOpenIssue(101), makeOpenIssue(102)],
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

      const liveOutput = liveLines.join("\n");
      expect(liveOutput).toContain("hopper issue 101");

      const runs = store.listRuns();
      expect(runs).toHaveLength(2);

      const run101 = runs.find((run) => run.issue.number === 101);
      const run102 = runs.find((run) => run.issue.number === 102);

      expect(run101?.status).toBe("failed");
      expect(run102?.status).toBe("succeeded");
      expect(run101?.flowId).not.toBeNull();
      expect(run101?.flowId).toBe(run102?.flowId);
    } finally {
      harness.cleanup();
      store.close();
    }
  });

  test("delivers raw Other write-in secrets verbatim to agy acp stdin while redacting scrollback, RunStore, Run Context, and runs show", async () => {
    const rawSecret = "ghp_SecretToken1234567890abcdefghijklmn";

    const config: HopperConfig = {
      version: 1,
      defaultPipeline: "work",
      workspace: { mode: "in-place" },
      flow: DEFAULT_FLOW_FILTER,
      pipelines: {
        work: {
          conversation: "isolated",
          steps: [
            {
              name: "plan",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "accept-edits",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Plan #{{issue.number}}" },
              addToContext: {
                mode: "summarize",
                model: "gemini-4-hydrogen-low",
                timeoutSeconds: 30,
              },
            },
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
    };

    const projectDir = makeTempProject(config);
    const store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });
    const liveLines: string[] = [];

    const harness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-secret-1",
          elicitations: [
            {
              id: "elic-secret",
              chunksBefore: [`Checking token ${rawSecret} before asking.`],
              requestedSchema: makeSingleSelectSchema(
                `Confirm override for ${rawSecret}?`,
                [{ const: "default", title: "Default" }],
                true
              ),
            },
          ],
          finalChunks: ["Planned securely."],
        },
        {
          sessionId: "conv-secret-2",
          finalChunks: ["Implemented securely."],
        },
      ],
      printTurns: [
        {
          conversationId: "conv-secret-1",
          response: "Summary without secret.",
        },
      ],
    });

    const promptChunks: string[] = [];

    const fake = createFakeRunHost({
      cwd: projectDir,
      env: harness.env(),
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: true,
        isCI: false,
        promptAgentQuestions: async (options) => {
          const stdin = new PassThrough();

          const resultPromise = promptAgentQuestions({
            ...options,
            stdin,
            stdout: {
              write: (chunk) => {
                promptChunks.push(chunk);

                return true;
              },
            },
          });

          // Select option 2 ("Other (free text)"), type raw secret, press Enter.
          stdin.write("\u001B[B");
          stdin.write("\r");
          stdin.write(rawSecret);
          stdin.write("\r");

          return await resultPromise;
        },
        stdout: (line) => {
          liveLines.push(line);
        },
      },
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const result = await executeIssue(["154"], {}, fake.host);

      expect(result.exitCode).toBe(0);

      const transcript = harness.readTranscript();

      // 1. Raw secret MUST reach agy acp stdin verbatim!
      const elicReply = getInboundWireMessages(transcript, 0).find(
        (entry) => entry.message.id === "elic-secret"
      );

      expect(elicReply?.message.result).toEqual({
        action: "accept",
        content: {
          q1_other: rawSecret,
        },
      });

      // 2. Step 2 <agent-questions> Run Context MUST be redacted
      const step2Prompt = getInboundWireMessages(transcript, 1).find(
        (entry) => entry.message.method === "session/prompt"
      );

      const step2PromptJson = JSON.stringify(step2Prompt?.message ?? {});
      expect(step2PromptJson).toContain("<agent-questions>");
      expect(step2PromptJson).toContain("[REDACTED]");
      expect(step2PromptJson).not.toContain(rawSecret);

      // 3. Live scrollback and raw-TTY prompt output MUST be redacted
      const liveOutput = `${liveLines.join("\n")}\n${promptChunks.join("")}`;
      expect(liveOutput).toContain("[REDACTED]");
      expect(liveOutput).not.toContain(rawSecret);

      // 4. SQLite RunStore + runs show (plain & JSON) MUST be redacted
      const runId = store.listRuns()[0]?.id ?? "";
      const { plainText, jsonText } = inspectRunShow(store, runId);
      expect(plainText).toContain("[REDACTED]");
      expect(plainText).not.toContain(rawSecret);
      expect(jsonText).toContain("[REDACTED]");
      expect(jsonText).not.toContain(rawSecret);
    } finally {
      harness.cleanup();
      store.close();
    }
  });
});
