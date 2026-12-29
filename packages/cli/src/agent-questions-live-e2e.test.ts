import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import type { HopperConfig } from "../../core/src/hopper-config-schema.ts";
import { createRunStore } from "../../core/src/run-store.ts";
import type { RunWithSteps } from "../../core/src/run-store.ts";
import {
  buildIsolatedCliEnv,
  createFakeGhStub,
  createTempGitProject,
  DEFAULT_E2E_FLOW_FILTER,
  runHopperCli,
  spawnHopperInPty,
} from "./testing/pty-e2e-harness.ts";

const LIVE_E2E_ENABLED = process.env.HOPPER_LIVE_E2E === "1";
const DEFAULT_LIVE_MODEL = "gemini-4-hydrogen-low";
const LIVE_TEST_TIMEOUT_MS = 120_000;
const LIVE_STEP_TIMEOUT_SECONDS = 90;

const resolveLiveModel = (): string => {
  const configured = process.env.HOPPER_LIVE_E2E_MODEL?.trim() ?? "";

  return configured.length > 0 ? configured : DEFAULT_LIVE_MODEL;
};

const assertLiveAgyReady = (env: NodeJS.ProcessEnv): void => {
  const agyPath = Bun.which("agy", { PATH: env.PATH });

  if (agyPath === null) {
    throw new Error(
      "HOPPER_LIVE_E2E=1 requires `agy` to be installed and on PATH, but `agy` was not found."
    );
  }

  const authCheck = Bun.spawnSync([agyPath, "login", "--status"], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });

  if (authCheck.exitCode !== 0) {
    const stderrText = authCheck.stderr.toString("utf-8").trim();
    const stdoutText = authCheck.stdout.toString("utf-8").trim();
    let detail = `exit code ${authCheck.exitCode}`;

    if (stderrText.length > 0) {
      detail = stderrText;
    } else if (stdoutText.length > 0) {
      detail = stdoutText;
    }

    throw new Error(
      `HOPPER_LIVE_E2E=1 requires an authenticated \`agy\` CLI (\`agy login --status\` failed: ${detail}).`
    );
  }
};

const findOptionStepsToBeta = (renderedOutput: string): number => {
  const lines = renderedOutput.split(/\r?\n/u);
  const optionLines = lines.filter((line) => /\d+\.\s+/u.test(line));

  for (const [idx, line] of optionLines.entries()) {
    if (line.includes("BETA")) {
      return idx;
    }
  }

  // Default to the second option (1 down arrow) when ALPHA is first and BETA is second.
  return 1;
};

const makeLiveTwoStepConfig = (model: string): HopperConfig => ({
  version: 1,
  defaultPipeline: "live-e2e",
  workspace: { mode: "in-place" },
  flow: DEFAULT_E2E_FLOW_FILTER,
  pipelines: {
    "live-e2e": {
      conversation: "isolated",
      steps: [
        {
          name: "ask-and-write",
          type: "prompt",
          model,
          permissions: "accept-edits",
          timeoutSeconds: LIVE_STEP_TIMEOUT_SECONDS,
          prompt: {
            source: "inline",
            text: [
              "Before doing any file edits, you MUST call the `ask_question` tool with exactly one single-select question.",
              'The question must ask the user to choose between exactly two options in this order: option 1 "ALPHA" and option 2 "BETA".',
              "After the user answers, write ONLY the exact chosen word (ALPHA or BETA, nothing else) to `.hopper-e2e-answer.txt` in the repository root, then stop.",
            ].join("\n"),
          },
          addToContext: {
            mode: "summarize",
            model,
            timeoutSeconds: LIVE_STEP_TIMEOUT_SECONDS,
          },
        },
        {
          name: "read-answer",
          type: "command",
          command: "cat .hopper-e2e-answer.txt",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
      ],
    },
  },
});

const assertLiveRunJson = (parsedRun: RunWithSteps): void => {
  expect(parsedRun.status).toBe("succeeded");
  expect(parsedRun.humanWaitMs).toBeGreaterThan(0);

  const step1 = parsedRun.steps[0]?.detail;
  expect(step1?.stepType).toBe("prompt");

  if (step1?.stepType === "prompt") {
    expect(step1.activeExecutionMs).toBeGreaterThan(0);
    expect(step1.humanWaitMs).toBeGreaterThan(0);
    expect(step1.summarization?.status).toBe("succeeded");

    if (step1.summarization?.status === "succeeded") {
      expect(step1.summarization.summary.text.trim().length).toBeGreaterThan(0);
    }

    expect(step1.agentQuestions.length).toBeGreaterThanOrEqual(1);

    const answeredRound = step1.agentQuestions.find(
      (round) => round.outcome === "answered"
    );

    expect(answeredRound).toBeDefined();

    const hasBetaAnswer =
      answeredRound?.questions.some(
        (question) =>
          question.answer.status === "answered" &&
          (question.answer.selectedOptions.some((opt) =>
            opt.includes("BETA")
          ) ||
            (question.answer.otherText?.includes("BETA") ?? false))
      ) ?? false;

    expect(hasBetaAnswer).toBe(true);
  }

  const step2 = parsedRun.steps[1]?.detail;
  expect(step2?.stepType).toBe("command");

  if (step2?.stepType === "command") {
    const outcome = step2.attempts[0]?.outcome;
    expect(outcome?.status).toBe("succeeded");

    if (outcome?.status === "succeeded") {
      expect(outcome.stdout.text).toContain("BETA");
    }
  }
};

describe.skipIf(!LIVE_E2E_ENABLED || process.platform === "win32")(
  "Agent Questions live agy two-step PTY acceptance (HOPPER_LIVE_E2E=1)",
  () => {
    test(
      "runs an isolated two-step pipeline against live agy, selects BETA, and verifies runs show JSON",
      async () => {
        const model = resolveLiveModel();
        assertLiveAgyReady(process.env);

        const project = createTempGitProject(
          makeLiveTwoStepConfig(model),
          "hopper-live-e2e-"
        );

        const gh = createFakeGhStub([
          {
            number: 1,
            title: "Live agy two-step Agent Question verification",
            body: "Ask a single-select question (ALPHA vs BETA) and write the answer to .hopper-e2e-answer.txt.",
          },
        ]);

        // Keep real HOME so live `agy` retains its host authentication,
        // while isolating XDG_STATE_HOME/XDG_CONFIG_HOME and overriding `gh` via PATH.
        const env = buildIsolatedCliEnv({
          baseEnv: process.env,
          prependPathDirs: [gh.binDir],
          xdgStateHome: project.xdgStateHome,
          xdgConfigHome: project.xdgConfigHome,
        });

        const pty = spawnHopperInPty({
          args: ["issue", "1"],
          cwd: project.projectDir,
          env,
        });

        try {
          // Wait for the rendered raw-TTY picker (hint + numbered BETA option) so
          // earlier agent prose mentioning BETA cannot trigger premature keystrokes.
          const outputAtPrompt = await pty.waitForOutput(
            /Up\/Down move[\s\S]*\d+\.\s+.*BETA/u,
            90_000
          );

          expect(outputAtPrompt).toContain("ALPHA");
          expect(outputAtPrompt).toContain("BETA");

          // Pause briefly so humanWaitMs > 0 is guaranteed.
          await Bun.sleep(150);

          const stepsDown = findOptionStepsToBeta(outputAtPrompt);

          for (let step = 0; step < stepsDown; step += 1) {
            pty.write("\u001B[B");
            // oxlint-disable-next-line no-await-in-loop -- Space arrow keypresses slightly for reliable TTY delivery.
            await Bun.sleep(30);
          }

          pty.write("\r");

          const ptyResult = await pty.waitForExit(LIVE_TEST_TIMEOUT_MS);
          expect(ptyResult.exitCode).toBe(0);

          const answerFileContents = readFileSync(
            path.join(project.projectDir, ".hopper-e2e-answer.txt"),
            "utf-8"
          ).trim();

          expect(answerFileContents).toContain("BETA");

          const store = createRunStore({ dbPath: project.runsDbPath });
          let runId = "";
          let savedRun: RunWithSteps | null = null;

          try {
            const runs = store.listRuns();
            expect(runs).toHaveLength(1);
            runId = runs[0]?.id ?? "";
            savedRun = store.getRun(runId);
          } finally {
            store.close();
          }

          expect(runId.length).toBeGreaterThan(0);
          expect(savedRun).not.toBeNull();

          const showCli = await runHopperCli({
            args: ["runs", "show", runId, "--format", "json"],
            cwd: project.projectDir,
            env,
          });

          expect(showCli.exitCode).toBe(0);
          expect(JSON.parse(showCli.stdout)).toEqual(savedRun);

          if (savedRun !== null) {
            assertLiveRunJson(savedRun);
          }
        } finally {
          pty.close();
          gh.cleanup();
          project.cleanup();
        }
      },
      LIVE_TEST_TIMEOUT_MS
    );
  }
);
