import { describe, expect, test } from "bun:test";

import type { HopperConfig } from "../../core/src/hopper-config-schema.ts";
import { createRunStore } from "../../core/src/run-store.ts";
import type { RunWithSteps } from "../../core/src/run-store.ts";
import { createFakeAgyHarness } from "../../core/src/testing/fake-agy-harness.ts";
import {
  buildIsolatedCliEnv,
  createFakeGhStub,
  createTempGitProject,
  DEFAULT_E2E_FLOW_FILTER,
  getInboundWireMessages,
  isDeclineWireResult,
  spawnHopperInPty,
} from "./testing/pty-e2e-harness.ts";

const SHOW_CURSOR = "\u001B[?25h";
const HIDE_CURSOR = "\u001B[?25l";

const makeTwoStepConfig = (): HopperConfig => ({
  version: 1,
  defaultPipeline: "work",
  workspace: { mode: "in-place" },
  flow: DEFAULT_E2E_FLOW_FILTER,
  pipelines: {
    work: {
      conversation: "isolated",
      steps: [
        {
          name: "plan",
          type: "prompt",
          model: "claude-sonnet-4",
          permissions: "accept-edits",
          timeoutSeconds: 30,
          prompt: { source: "inline", text: "Plan #{{issue.number}}" },
          addToContext: {
            mode: "summarize",
            model: "gemini-4-hydrogen-low",
            timeoutSeconds: 30,
          },
        },
        {
          name: "verify",
          type: "command",
          command: "echo STEP2_PTY_OK",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
      ],
    },
  },
});

const makeSingleQuestionSchema = () => ({
  type: "object",
  properties: {
    q1: {
      type: "string",
      title: "Choose deployment target",
      oneOf: [
        { const: "ALPHA", title: "ALPHA" },
        { const: "BETA", title: "BETA" },
      ],
    },
  },
});

const assertHappyPathPromptStep = (saved: RunWithSteps): void => {
  const step1 = saved.steps[0]?.detail;
  expect(step1?.stepType).toBe("prompt");

  if (step1?.stepType !== "prompt") {
    return;
  }

  expect(step1.humanWaitMs).toBeGreaterThan(0);
  expect(step1.activeExecutionMs).toBeGreaterThan(0);
  expect(step1.summarization?.status).toBe("succeeded");

  if (step1.summarization?.status === "succeeded") {
    expect(step1.summarization.summary.text).toContain(
      "Selected BETA deployment target."
    );
  }

  expect(step1.agentQuestions).toHaveLength(1);
  expect(step1.agentQuestions[0]?.outcome).toBe("answered");
  expect(step1.agentQuestions[0]?.questions[0]?.answer).toEqual({
    status: "answered",
    selectedOptions: ["BETA"],
    otherText: null,
  });
};

const assertHappyPathCommandStep = (saved: RunWithSteps): void => {
  const step2 = saved.steps[1]?.detail;
  expect(step2?.stepType).toBe("command");

  if (step2?.stepType !== "command") {
    return;
  }

  const outcome = step2.attempts[0]?.outcome;
  expect(outcome?.status).toBe("succeeded");

  if (outcome?.status === "succeeded") {
    expect(outcome.stdout.text).toContain("STEP2_PTY_OK");
  }
};

const assertHappyPathSavedRun = (saved: RunWithSteps): void => {
  expect(saved.status).toBe("succeeded");
  expect(saved.humanWaitMs).toBeGreaterThan(0);
  assertHappyPathPromptStep(saved);
  assertHappyPathCommandStep(saved);
};

describe.skipIf(process.platform === "win32")(
  "Agent Questions POSIX Bun.Terminal PTY subprocess acceptance",
  () => {
    test("1. attended two-step happy path (hopper issue) exits 0 and persists Run Store state", async () => {
      const project = createTempGitProject(makeTwoStepConfig());

      const gh = createFakeGhStub([
        { number: 1, title: "Two-step PTY happy path" },
      ]);

      const agy = createFakeAgyHarness({
        acpTurns: [
          {
            sessionId: "pty-happy-session",
            elicitations: [
              {
                id: "elic-pty-1",
                chunksBefore: ["Need one quick choice before continuing."],
                requestedSchema: makeSingleQuestionSchema(),
              },
            ],
            finalChunks: ["Applied BETA configuration."],
          },
        ],
        printTurns: [
          {
            conversationId: "pty-happy-session",
            response: "Selected BETA deployment target.",
          },
        ],
      });

      const env = buildIsolatedCliEnv({
        baseEnv: agy.env(),
        prependPathDirs: [gh.binDir],
        xdgStateHome: project.xdgStateHome,
        xdgConfigHome: project.xdgConfigHome,
        homeDir: project.homeDir,
      });

      const pty = spawnHopperInPty({
        args: ["issue", "1"],
        cwd: project.projectDir,
        env,
      });

      try {
        await pty.waitForOutput("Choose deployment target");
        // Pause briefly so humanWaitMs > 0 is guaranteed.
        await Bun.sleep(40);
        // Move cursor down to BETA and submit.
        pty.write("\u001B[B");
        await Bun.sleep(20);
        pty.write("\r");

        const result = await pty.waitForExit();

        expect(result.exitCode).toBe(0);
        expect(result.strippedOutput).toContain(
          "Need one quick choice before continuing."
        );
        expect(result.strippedOutput).toContain(
          "Q1: Choose deployment target -> BETA"
        );
        expect(result.strippedOutput).toContain("wait)");
        expect(result.strippedOutput).toContain("Status: succeeded");

        const store = createRunStore({ dbPath: project.runsDbPath });

        try {
          const runs = store.listRuns();
          expect(runs).toHaveLength(1);
          const runId = runs[0]?.id ?? "";
          const saved = store.getRun(runId);
          expect(saved).not.toBeNull();

          if (saved !== null) {
            assertHappyPathSavedRun(saved);
          }
        } finally {
          store.close();
        }
      } finally {
        pty.close();
        agy.cleanup();
        gh.cleanup();
        project.cleanup();
      }
    }, 25_000);

    test("2. attended Ctrl+C (\\x03) and Esc (\\x1b) interrupts send session/cancel, restore terminal, persist interrupted, and exit 130", async () => {
      const interrupts = [
        { label: "ctrl-c", sequence: "\u0003" },
        { label: "escape", sequence: "\u001B" },
      ] as const;

      for (const interruptCase of interrupts) {
        const project = createTempGitProject(makeTwoStepConfig());

        const gh = createFakeGhStub([
          { number: 1, title: `Interrupt via ${interruptCase.label}` },
        ]);

        const agy = createFakeAgyHarness({
          acpTurns: [
            {
              sessionId: `pty-${interruptCase.label}-session`,
              elicitations: [
                {
                  id: `elic-${interruptCase.label}`,
                  requestedSchema: makeSingleQuestionSchema(),
                },
              ],
            },
          ],
        });

        const env = buildIsolatedCliEnv({
          baseEnv: agy.env(),
          prependPathDirs: [gh.binDir],
          xdgStateHome: project.xdgStateHome,
          xdgConfigHome: project.xdgConfigHome,
          homeDir: project.homeDir,
        });

        const pty = spawnHopperInPty({
          args: ["issue", "1"],
          cwd: project.projectDir,
          env,
        });

        try {
          // oxlint-disable-next-line no-await-in-loop -- Run Ctrl+C and Esc PTY interrupt scenarios sequentially.
          await pty.waitForOutput("Choose deployment target");
          // oxlint-disable-next-line no-await-in-loop -- Brief settle so raw mode is active before sending keystroke.
          await Bun.sleep(40);
          pty.write(interruptCase.sequence);

          // oxlint-disable-next-line no-await-in-loop -- Wait for PTY subprocess exit.
          const result = await pty.waitForExit();

          expect(result.exitCode).toBe(130);

          // Cursor visibility and termios flags (ECHO/ICANON) restored after picker.
          const lastHide = result.rawOutput.lastIndexOf(HIDE_CURSOR);
          const lastShow = result.rawOutput.lastIndexOf(SHOW_CURSOR);
          expect(lastShow).toBeGreaterThan(lastHide);
          expect(result.localFlags).toBe(result.initialLocalFlags);

          const inbound = getInboundWireMessages(agy.readTranscript());
          expect(
            inbound.some((entry) => entry.message.method === "session/cancel")
          ).toBe(true);

          const store = createRunStore({ dbPath: project.runsDbPath });

          try {
            const runs = store.listRuns();
            expect(runs).toHaveLength(1);
            const saved = store.getRun(runs[0]?.id ?? "");
            expect(saved?.status).toBe("interrupted");

            if (saved?.steps[0]?.detail.stepType === "prompt") {
              expect(saved.steps[0].detail.agentQuestions[0]?.outcome).toBe(
                "interrupted"
              );
            }
          } finally {
            store.close();
          }
        } finally {
          pty.close();
          agy.cleanup();
          gh.cleanup();
          project.cleanup();
        }
      }
    }, 30_000);

    test("3. attended SIGTERM while a question prompt is open tears down prompt, sends session/cancel, persists interrupted, and exits 143", async () => {
      const project = createTempGitProject(makeTwoStepConfig());

      const gh = createFakeGhStub([
        { number: 1, title: "Interrupt via SIGTERM" },
      ]);

      const agy = createFakeAgyHarness({
        acpTurns: [
          {
            sessionId: "pty-sigterm-session",
            elicitations: [
              {
                id: "elic-sigterm",
                requestedSchema: makeSingleQuestionSchema(),
              },
            ],
          },
        ],
      });

      const env = buildIsolatedCliEnv({
        baseEnv: agy.env(),
        prependPathDirs: [gh.binDir],
        xdgStateHome: project.xdgStateHome,
        xdgConfigHome: project.xdgConfigHome,
        homeDir: project.homeDir,
      });

      const pty = spawnHopperInPty({
        args: ["issue", "1"],
        cwd: project.projectDir,
        env,
      });

      try {
        await pty.waitForOutput("Choose deployment target");
        await Bun.sleep(40);
        pty.kill("SIGTERM");

        const result = await pty.waitForExit();

        expect(result.exitCode).toBe(143);

        const lastHide = result.rawOutput.lastIndexOf(HIDE_CURSOR);
        const lastShow = result.rawOutput.lastIndexOf(SHOW_CURSOR);
        expect(lastShow).toBeGreaterThan(lastHide);
        // Verify all initial termios local flags (ECHO, ICANON, ISIG, etc.) are restored.
        // oxlint-disable-next-line no-bitwise -- Termios c_lflag is a POSIX bitmask.
        expect(result.localFlags & result.initialLocalFlags).toBe(
          result.initialLocalFlags
        );

        const inbound = getInboundWireMessages(agy.readTranscript());
        expect(
          inbound.some((entry) => entry.message.method === "session/cancel")
        ).toBe(true);

        const store = createRunStore({ dbPath: project.runsDbPath });

        try {
          const runs = store.listRuns();
          expect(runs).toHaveLength(1);
          const saved = store.getRun(runs[0]?.id ?? "");
          expect(saved?.status).toBe("interrupted");

          if (saved?.steps[0]?.detail.stepType === "prompt") {
            expect(saved.steps[0].detail.agentQuestions[0]?.outcome).toBe(
              "interrupted"
            );
          }
        } finally {
          store.close();
        }
      } finally {
        pty.close();
        agy.cleanup();
        gh.cleanup();
        project.cleanup();
      }
    }, 25_000);

    test("4. hopper flow --yes on a real TTY stays unattended, fails fast via session/cancel, prints hopper issue remediation, and exits 1", async () => {
      const project = createTempGitProject(makeTwoStepConfig());

      const gh = createFakeGhStub([
        { number: 1, title: "Flow unattended on TTY" },
      ]);

      const agy = createFakeAgyHarness({
        acpTurns: [
          {
            sessionId: "pty-flow-unattended",
            elicitations: [
              {
                id: "elic-flow-tty",
                requestedSchema: makeSingleQuestionSchema(),
              },
            ],
          },
        ],
      });

      const env = buildIsolatedCliEnv({
        baseEnv: agy.env(),
        prependPathDirs: [gh.binDir],
        xdgStateHome: project.xdgStateHome,
        xdgConfigHome: project.xdgConfigHome,
        homeDir: project.homeDir,
      });

      const pty = spawnHopperInPty({
        args: ["flow", "--yes"],
        cwd: project.projectDir,
        env,
      });

      try {
        const result = await pty.waitForExit();

        expect(result.exitCode).toBe(1);
        expect(result.strippedOutput).toContain("hopper issue 1");

        const inbound = getInboundWireMessages(agy.readTranscript());
        expect(
          inbound.some((entry) => entry.message.method === "session/cancel")
        ).toBe(true);
        expect(inbound.some((entry) => isDeclineWireResult(entry))).toBe(false);

        const store = createRunStore({ dbPath: project.runsDbPath });

        try {
          const runs = store.listRuns();
          expect(runs).toHaveLength(1);
          const saved = store.getRun(runs[0]?.id ?? "");
          expect(saved?.status).toBe("failed");

          if (saved?.steps[0]?.detail.stepType === "prompt") {
            expect(saved.steps[0].detail.failure?.kind).toBe(
              "unattended-agent-question"
            );
            expect(saved.steps[0].detail.agentQuestions[0]?.outcome).toBe(
              "unattended-rejected"
            );
          }
        } finally {
          store.close();
        }
      } finally {
        pty.close();
        agy.cleanup();
        gh.cleanup();
        project.cleanup();
      }
    }, 25_000);

    test("5. mid-question agy crash aborts picker, restores cursor and raw mode, exits 1 cleanly, and persists failed Run with interrupted question round", async () => {
      const project = createTempGitProject(makeTwoStepConfig());

      const gh = createFakeGhStub([
        { number: 1, title: "Mid-question agy crash in PTY" },
      ]);

      const agy = createFakeAgyHarness({
        acpTurns: [
          {
            sessionId: "pty-crash-mid-q-session",
            elicitations: [
              {
                id: "elic-pty-crash",
                requestedSchema: makeSingleQuestionSchema(),
                crashAfterMs: 120,
                crashExitCode: 1,
                crashStderr: "fatal: agy crashed mid-question\n",
              },
            ],
          },
        ],
      });

      const env = buildIsolatedCliEnv({
        baseEnv: agy.env(),
        prependPathDirs: [gh.binDir],
        xdgStateHome: project.xdgStateHome,
        xdgConfigHome: project.xdgConfigHome,
        homeDir: project.homeDir,
      });

      const pty = spawnHopperInPty({
        args: ["issue", "1"],
        cwd: project.projectDir,
        env,
      });

      try {
        await pty.waitForOutput("Choose deployment target");

        const result = await pty.waitForExit();

        expect(result.exitCode).toBe(1);
        expect(result.strippedOutput).not.toContain("still waiting");
        expect(result.strippedOutput).not.toContain("CLI failed:");
        expect(result.strippedOutput).toContain("Status: failed");

        // Cursor visibility and termios flags (ECHO/ICANON) restored after picker cleanup.
        const lastHide = result.rawOutput.lastIndexOf(HIDE_CURSOR);
        const lastShow = result.rawOutput.lastIndexOf(SHOW_CURSOR);
        expect(lastShow).toBeGreaterThan(lastHide);
        // oxlint-disable-next-line no-bitwise -- Termios c_lflag is a POSIX bitmask.
        expect(result.localFlags & result.initialLocalFlags).toBe(
          result.initialLocalFlags
        );

        const inbound = getInboundWireMessages(agy.readTranscript());
        expect(
          inbound.some((entry) => entry.message.method === "session/cancel")
        ).toBe(false);

        const store = createRunStore({ dbPath: project.runsDbPath });

        try {
          const runs = store.listRuns();
          expect(runs).toHaveLength(1);
          const saved = store.getRun(runs[0]?.id ?? "");
          expect(saved?.status).toBe("failed");
          expect(saved?.steps[0]?.status).toBe("failed");

          if (saved?.steps[0]?.detail.stepType === "prompt") {
            expect(saved.steps[0].detail.failure?.kind).toBe("agy-error");
            expect(saved.steps[0].detail.agentQuestions).toHaveLength(1);
            expect(saved.steps[0].detail.agentQuestions[0]?.outcome).toBe(
              "interrupted"
            );
          }
        } finally {
          store.close();
        }
      } finally {
        pty.close();
        agy.cleanup();
        gh.cleanup();
        project.cleanup();
      }
    }, 25_000);
  }
);
