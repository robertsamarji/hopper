/**
 * THROWAWAY PROTOTYPE for #143:
 * "Prototype two-step interactive flow with agy acp and inline Bunli prompts"
 *
 * Question being answered:
 * Does the `agy acp` + inline Bunli prompt interaction model decided in #140
 * feel clean, reliable, and glitch-free in a real terminal across:
 *   1. Terminal handoff (spinner pause -> buffered agent context -> inline select/multiselect/Other -> Q->A scrollback -> spinner resume)
 *   2. Partial-batch skip semantics (omitting skipped q{i} keys vs whole-batch decline)
 *   3. Ctrl+C / Esc cancellation (`session/cancel`, exit code 130) & paused `timeoutSeconds`
 *   4. End-to-end two-step feel (prompt Step -> user answers -> Step continues -> command Step prints output)
 */

import { parseArgs } from "node:util";

import { createCLI, defineCommand } from "@bunli/core";

import {
  createPauseableTimer,
  runAgyAcpTurn,
} from "./acp-client.ts";
import type {
  AcpTurnResult,
  ElicitationReply,
  ElicitationRequest,
  ParsedAskQuestion,
} from "./acp-client.ts";
import {
  createPlainPromptDriver,
  createPlainSpinnerFactory,
} from "./plain-prompts.ts";
import type { PromptDriverLike, SpinnerLike } from "./plain-prompts.ts";

const SENTINEL_OTHER = "__hopper_other__";
const SENTINEL_SKIP = "__hopper_skip__";

type ScenarioName = "two-step" | "multi-round" | "timeout-pause" | "mock";
type PromptEngineName = "bunli" | "plain";

interface ExchangeLogEntry {
  round: number;
  precedingContext: string;
  wireReply: ElicitationReply;
  summaries: string[];
}

const SCENARIO_PROMPTS: Record<Exclude<ScenarioName, "mock">, string> = {
  "two-step": [
    "You are helping design a tiny CLI greeting banner for a demo.",
    "First, write a brief 2-sentence note explaining that you need the user's size and garnish preferences before drafting the banner.",
    "Then call ask_question ONCE with exactly 2 questions:",
    '1) question: "Pick a banner size", is_multi_select: false, options: ["Compact", "Standard", "Deluxe"]',
    '2) question: "Pick banner accents", is_multi_select: true, options: ["Emoji", "Border", "Timestamp"]',
    "After ask_question returns, write a concise 2-line confirmation summarizing the exact choices (or noting if any were skipped) so a subsequent shell step can print it.",
  ].join("\n"),

  "multi-round": [
    "You are running a 2-round interactive demo.",
    "Round 1: Write 1 sentence introducing Round 1, then call ask_question with ONE single-select question: \"Choose a beverage\" with options [\"Coffee\", \"Tea\"].",
    "Round 2: After receiving Round 1's answer, write 1 sentence reacting to that beverage choice, then call ask_question a SECOND time with ONE multi-select question: \"Add extras\" with options [\"Milk\", \"Sugar\", \"Lemon\"].",
    "Finally, after Round 2 returns, reply with a 2-line order summary incorporating both rounds.",
  ].join("\n"),

  "timeout-pause": [
    "You are testing pauseable active-execution timeouts.",
    "Immediately write 1 short sentence telling the user they can pause 15+ seconds before answering to verify the active timeout does not expire while waiting on them.",
    "Then call ask_question ONCE with 1 single-select question: \"Ready to resume?\" with options: [\"Yes, resume now\", \"Yes, with extra enthusiasm\"].",
    "After ask_question returns, reply with a single short sentence confirming the turn resumed and completed cleanly.",
  ].join("\n"),
};

const stdout = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const formatMs = (ms: number): string =>
  ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;

const createTwoStageSignals = () => {
  const controller = new AbortController();
  const forceKillController = new AbortController();
  let terminationSignal: "SIGINT" | "SIGTERM" | null = null;
  let sigintCount = 0;

  const onSigint = (): void => {
    sigintCount += 1;
    terminationSignal ??= "SIGINT";

    if (!controller.signal.aborted) {
      controller.abort("SIGINT");
    }

    if (sigintCount >= 2 && !forceKillController.signal.aborted) {
      forceKillController.abort("SIGINT");
    }
  };

  const onSigterm = (): void => {
    terminationSignal ??= "SIGTERM";

    if (!controller.signal.aborted) {
      controller.abort("SIGTERM");
    }
  };

  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  return {
    signal: controller.signal,
    forceKillSignal: forceKillController.signal,
    getTerminationSignal: () => terminationSignal,
    dispose: (): void => {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    },
  };
};

const promptSingleQuestion = async (
  prompt: PromptDriverLike,
  q: ParsedAskQuestion,
  prefix: string
): Promise<{
  skipped: boolean;
  constValue?: string;
  otherText?: string;
  summary: string;
}> => {
  const selectOptions = [
    ...q.options.map((opt) => ({ label: opt.title, value: opt.constValue })),
    ...(q.otherKey !== null
      ? [{ label: "Other (free text)", value: SENTINEL_OTHER }]
      : []),
    { label: "Skip", value: SENTINEL_SKIP },
  ];

  const picked = await prompt.select(`${prefix}${q.question}`, {
    options: selectOptions,
  });

  if (picked === SENTINEL_SKIP) {
    return {
      skipped: true,
      summary: `  Q${q.index}: ${q.question} -> (skipped)`,
    };
  }

  if (picked === SENTINEL_OTHER) {
    const freeText = await prompt.text(`${prefix}${q.question} (Other)`, {
      placeholder: "Type your answer...",
    });

    if (freeText.trim().length === 0) {
      return {
        skipped: true,
        summary: `  Q${q.index}: ${q.question} -> (skipped)`,
      };
    }

    return {
      skipped: false,
      otherText: freeText.trim(),
      summary: `  Q${q.index}: ${q.question} -> ${freeText.trim()}`,
    };
  }

  const label =
    q.options.find((opt) => opt.constValue === picked)?.title ?? picked;

  return {
    skipped: false,
    constValue: picked,
    summary: `  Q${q.index}: ${q.question} -> ${label}`,
  };
};

const promptMultiQuestion = async (
  prompt: PromptDriverLike,
  q: ParsedAskQuestion,
  prefix: string
): Promise<{
  skipped: boolean;
  constValues?: string[];
  otherText?: string;
  summary: string;
}> => {
  const multiOptions = [
    ...q.options.map((opt) => ({ label: opt.title, value: opt.constValue })),
    ...(q.otherKey !== null
      ? [{ label: "Other (free text)", value: SENTINEL_OTHER }]
      : []),
  ];

  const picked = await prompt.multiselect(`${prefix}${q.question}`, {
    options: multiOptions,
    min: 0,
  });

  const wantsOther = picked.includes(SENTINEL_OTHER);
  const regularValues = picked.filter((v) => v !== SENTINEL_OTHER);
  let otherText: string | undefined;

  if (wantsOther) {
    const entered = await prompt.text(`${prefix}${q.question} (Other)`, {
      placeholder: "Type additional write-in answer...",
    });

    if (entered.trim().length > 0) {
      otherText = entered.trim();
    }
  }

  if (regularValues.length === 0 && otherText === undefined) {
    return {
      skipped: true,
      summary: `  Q${q.index}: ${q.question} -> (skipped)`,
    };
  }

  const labels = regularValues.map(
    (val) => q.options.find((opt) => opt.constValue === val)?.title ?? val
  );

  if (otherText !== undefined) {
    labels.push(otherText);
  }

  return {
    skipped: false,
    constValues: regularValues.length > 0 ? regularValues : undefined,
    otherText,
    summary: `  Q${q.index}: ${q.question} -> ${labels.join(", ")}`,
  };
};

const runMockTurn = async (params: {
  timeoutSeconds: number;
  signal: AbortSignal;
  onAskQuestion: (
    request: ElicitationRequest,
    precedingContext: string,
    round: number
  ) => Promise<ElicitationReply>;
}): Promise<AcpTurnResult> => {
  let timedOut = false;
  let acpCancelSent = false;

  const timer = createPauseableTimer(params.timeoutSeconds * 1000, () => {
    timedOut = true;
    acpCancelSent = true;
  });

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const handle = setTimeout(resolve, ms);
      params.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(handle);
          resolve();
        },
        { once: true }
      );
    });

  timer.start();
  await sleep(900);

  if (params.signal.aborted || timedOut) {
    const timing = timer.stop();

    return {
      status: params.signal.aborted ? "cancelled" : "timed_out",
      sessionId: "mock-session-0001",
      stopReason: "cancelled",
      responseText: "",
      activeExecutionMs: timing.activeMs,
      humanWaitMs: timing.pausedMs,
      acpCancelSent: true,
      exitCode: 0,
      deniedActions: [],
      errorMessage: null,
    };
  }

  const round1Request: ElicitationRequest = {
    id: "mock-1",
    sessionId: "mock-session-0001",
    toolCallId: "call_mock_1",
    isAskQuestion: true,
    message: "The agent has 2 questions.",
    questions: [
      {
        index: 1,
        key: "q1",
        otherKey: "q1_other",
        question: "Pick a banner size",
        kind: "single",
        options: [
          { constValue: "1", title: "Compact" },
          { constValue: "2", title: "Standard" },
          { constValue: "3", title: "Deluxe" },
        ],
      },
      {
        index: 2,
        key: "q2",
        otherKey: "q2_other",
        question: "Pick banner accents",
        kind: "multi",
        options: [
          { constValue: "1", title: "Emoji" },
          { constValue: "2", title: "Border" },
          { constValue: "3", title: "Timestamp" },
        ],
      },
    ],
    rawParams: {},
  };

  timer.pause();
  const reply1 = await params.onAskQuestion(
    round1Request,
    "Before drafting the banner, I need two quick preferences so the format matches your terminal.",
    1
  );

  if (reply1.kind === "cancel-turn" || params.signal.aborted) {
    acpCancelSent = true;
    const timing = timer.stop();

    return {
      status: "cancelled",
      sessionId: "mock-session-0001",
      stopReason: "cancelled",
      responseText: "",
      activeExecutionMs: timing.activeMs,
      humanWaitMs: timing.pausedMs,
      acpCancelSent,
      exitCode: 0,
      deniedActions: [],
      errorMessage: null,
    };
  }

  timer.start();
  await sleep(900);

  const round2Request: ElicitationRequest = {
    id: "mock-2",
    sessionId: "mock-session-0001",
    toolCallId: "call_mock_2",
    isAskQuestion: true,
    message: "The agent has a question.",
    questions: [
      {
        index: 1,
        key: "q1",
        otherKey: "q1_other",
        question: "Confirm banner tone",
        kind: "single",
        options: [
          { constValue: "1", title: "Friendly" },
          { constValue: "2", title: "Minimal" },
        ],
      },
    ],
    rawParams: {},
  };

  timer.pause();
  const reply2 = await params.onAskQuestion(
    round2Request,
    "Got your layout preferences! One last quick check on tone before I hand off to the shell step.",
    2
  );

  if (reply2.kind === "cancel-turn" || params.signal.aborted) {
    acpCancelSent = true;
    const timing = timer.stop();

    return {
      status: "cancelled",
      sessionId: "mock-session-0001",
      stopReason: "cancelled",
      responseText: "",
      activeExecutionMs: timing.activeMs,
      humanWaitMs: timing.pausedMs,
      acpCancelSent,
      exitCode: 0,
      deniedActions: [],
      errorMessage: null,
    };
  }

  timer.start();
  await sleep(800);
  const timing = timer.stop();

  const summary = `Mock turn complete! Round 1 wire=${JSON.stringify(reply1)} | Round 2 wire=${JSON.stringify(reply2)}`;

  return {
    status: "completed",
    sessionId: "mock-session-0001",
    stopReason: "end_turn",
    responseText: summary,
    activeExecutionMs: timing.activeMs,
    humanWaitMs: timing.pausedMs,
    acpCancelSent,
    exitCode: 0,
    deniedActions: [],
    errorMessage: null,
  };
};

const parsePrototypeFlags = (argv: readonly string[]) => {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      scenario: { type: "string", short: "s", default: "two-step" },
      engine: { type: "string", short: "e", default: "bunli" },
      model: { type: "string", short: "m", default: "gemini-4-hydrogen-low" },
      timeout: { type: "string", short: "t" },
      "raw-spinner-stop": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
    strict: false,
  });

  if (values.help === true) {
    stdout(
      [
        "Throwaway Prototype (#143): agy acp + inline Bunli Agent Questions",
        "",
        "Usage: bun packages/cli/agent-questions-prototype/index.ts [options]",
        "",
        "Options:",
        "  -s, --scenario <name>   two-step (default) | multi-round | timeout-pause | mock",
        "  -e, --engine <name>     bunli (default, exact Bunli runtime) | plain (raw-TTY comparison)",
        "  -m, --model <slug>      Live agy model slug (default: gemini-4-hydrogen-low)",
        "  -t, --timeout <secs>    Active execution timeoutSeconds (default: 45, or 12 for timeout-pause)",
        "      --raw-spinner-stop  Use spinner.stop() with no args instead of spinner.stop('')",
        "  -h, --help              Show this help",
      ].join("\n")
    );
    process.exit(0);
  }

  const rawScenario = String(values.scenario ?? "two-step");
  const scenario: ScenarioName =
    rawScenario === "two-step" ||
    rawScenario === "multi-round" ||
    rawScenario === "timeout-pause" ||
    rawScenario === "mock"
      ? rawScenario
      : "two-step";

  const rawEngine = String(values.engine ?? "bunli");
  const engine: PromptEngineName = rawEngine === "plain" ? "plain" : "bunli";
  const model = String(values.model ?? "gemini-4-hydrogen-low");
  const parsedTimeout =
    values.timeout !== undefined ? Number(values.timeout) : undefined;
  const timeout =
    parsedTimeout !== undefined && Number.isFinite(parsedTimeout) && parsedTimeout > 0
      ? parsedTimeout
      : undefined;

  return {
    scenario,
    engine,
    model,
    timeout,
    rawSpinnerStop: values["raw-spinner-stop"] === true,
  };
};

const parsedFlags = parsePrototypeFlags(process.argv.slice(2));
let desiredExitCode = 0;

const runCommand = defineCommand({
  name: "run",
  description:
    "Run throwaway two-step interactive Agent Question prototype (live agy acp or --scenario mock)",
  handler: async ({ cwd, prompt, spinner, signal: bunliSignal }) => {
    const flags = parsedFlags;
    const scenario = flags.scenario as ScenarioName;
    const engine = flags.engine as PromptEngineName;
    const timeoutSeconds =
      flags.timeout ?? (scenario === "timeout-pause" ? 12 : 45);

    const twoStage = createTwoStageSignals();
    const combinedSignal = AbortSignal.any([twoStage.signal, bunliSignal]);

    const activePrompt: PromptDriverLike =
      engine === "bunli"
        ? {
            select: async (message, opts) =>
              await prompt.select(message, { ...opts, mode: "inline" }),
            multiselect: async (message, opts) =>
              await prompt.multiselect(message, { ...opts, mode: "inline" }),
            text: async (message, opts) =>
              await prompt.text(message, { ...opts, mode: "inline" }),
          }
        : createPlainPromptDriver(combinedSignal);

    const spinnerFactory =
      engine === "bunli"
        ? (text?: string): SpinnerLike => spinner(text)
        : createPlainSpinnerFactory();

    const stepName = "plan-feature";
    const stepSpinnerLabel = `${stepName} (prompt · ${scenario === "mock" ? "mock" : flags.model})...`;
    const exchanges: ExchangeLogEntry[] = [];

    let activeSpinner: SpinnerLike | null = null;

    const startSpinner = (label: string): void => {
      if (!process.stdout.isTTY) {
        stdout(`▸ ${label}`);

        return;
      }

      activeSpinner = spinnerFactory(label);
      activeSpinner.start(label);
    };

    const pauseSpinner = (): void => {
      if (activeSpinner === null) {
        return;
      }

      if (flags.rawSpinnerStop) {
        activeSpinner.stop();
      } else {
        activeSpinner.stop("");
      }

      activeSpinner = null;
    };

    stdout("────────────────────────────────────────────────────────────");
    stdout(
      `PROTOTYPE (#143) | scenario=${scenario} | engine=${engine} | timeout=${timeoutSeconds}s`
    );
    stdout(
      "Question: Does agy acp + inline prompts feel clean across pause -> Q&A -> resume -> command step?"
    );
    stdout("────────────────────────────────────────────────────────────");
    stdout("");
    stdout("Issue #138: Two-step interactive Agent Question prototype");
    stdout(`Pipeline: prototype-two-step (isolated)`);
    stdout("");

    const handleAskQuestion = async (
      req: ElicitationRequest,
      precedingContext: string,
      round: number
    ): Promise<ElicitationReply> => {
      pauseSpinner();

      if (precedingContext.length > 0) {
        stdout("");
        stdout(precedingContext);
        stdout("");
      }

      const roundTag = round > 1 ? ` (round ${round})` : "";
      const qNoun =
        req.questions.length === 1
          ? "a question"
          : `${req.questions.length} questions`;

      stdout(`? ${stepName}${roundTag}: Agent has ${qNoun}`);

      const content: Record<string, string | string[]> = {};
      const summaries: string[] = [];
      let answeredCount = 0;

      try {
        for (let idx = 0; idx < req.questions.length; idx += 1) {
          const q = req.questions[idx]!;
          const prefix =
            req.questions.length > 1
              ? `[${idx + 1}/${req.questions.length}] `
              : "";

          if (q.kind === "single") {
            const ans = await promptSingleQuestion(activePrompt, q, prefix);
            summaries.push(ans.summary);

            if (!ans.skipped) {
              answeredCount += 1;

              if (ans.constValue !== undefined) {
                content[q.key] = ans.constValue;
              }

              if (ans.otherText !== undefined && q.otherKey !== null) {
                content[q.otherKey] = ans.otherText;
              }
            }
          } else {
            const ans = await promptMultiQuestion(activePrompt, q, prefix);
            summaries.push(ans.summary);

            if (!ans.skipped) {
              answeredCount += 1;

              if (ans.constValues !== undefined && ans.constValues.length > 0) {
                content[q.key] = ans.constValues;
              }

              if (ans.otherText !== undefined && q.otherKey !== null) {
                content[q.otherKey] = ans.otherText;
              }
            }
          }
        }
      } catch (error) {
        if (
          combinedSignal.aborted ||
          (error instanceof Error && error.name === "PromptCancelledError")
        ) {
          exchanges.push({
            round,
            precedingContext,
            wireReply: { kind: "cancel-turn" },
            summaries: ["  (cancelled -> sending session/cancel)"],
          });

          return { kind: "cancel-turn" };
        }

        throw error;
      }

      for (const line of summaries) {
        stdout(line);
      }

      const wireReply: ElicitationReply =
        answeredCount === 0
          ? { kind: "decline" }
          : { kind: "accept", content };

      exchanges.push({ round, precedingContext, wireReply, summaries });
      startSpinner(stepSpinnerLabel);

      return wireReply;
    };

    try {
      startSpinner(stepSpinnerLabel);

      const step1Result =
        scenario === "mock"
          ? await runMockTurn({
              timeoutSeconds,
              signal: combinedSignal,
              onAskQuestion: handleAskQuestion,
            })
          : await runAgyAcpTurn({
              cwd,
              model: flags.model,
              permissions: "plan",
              promptText: SCENARIO_PROMPTS[scenario],
              timeoutSeconds,
              signal: combinedSignal,
              forceKillSignal: twoStage.forceKillSignal,
              onAskQuestion: handleAskQuestion,
              onNonAskQuestionDeclined: (msg) => {
                stdout(`  ⚠ Auto-declined non-ask_question elicitation: ${msg}`);
              },
            });

      pauseSpinner();

      if (step1Result.status !== "completed") {
        const glyph = step1Result.status === "cancelled" ? "⊘" : "✗";
        stdout(
          `${glyph} ${stepName} (prompt, active ${formatMs(step1Result.activeExecutionMs)}, wait ${formatMs(step1Result.humanWaitMs)})`
        );

        desiredExitCode =
          step1Result.status === "cancelled"
            ? twoStage.getTerminationSignal() === "SIGTERM"
              ? 143
              : 130
            : 1;

        stdout("");
        stdout("─── Prototype State Summary ────────────────────────────────");
        stdout(`  status:            ${step1Result.status}`);
        stdout(`  sessionId:         ${step1Result.sessionId ?? "(none)"}`);
        stdout(`  stopReason:        ${step1Result.stopReason ?? "(none)"}`);
        stdout(`  acpCancelSent:     ${step1Result.acpCancelSent}`);
        stdout(
          `  terminationSignal: ${twoStage.getTerminationSignal() ?? "(Esc / prompt cancel)"}`
        );
        stdout(
          `  timing:            active=${formatMs(step1Result.activeExecutionMs)} / timeout=${timeoutSeconds}s | humanWait=${formatMs(step1Result.humanWaitMs)}`
        );
        stdout(`  intendedExitCode:  ${desiredExitCode}`);

        if (step1Result.errorMessage !== null) {
          stdout(`  error:             ${step1Result.errorMessage}`);
        }

        stdout("────────────────────────────────────────────────────────────");
        process.exitCode = desiredExitCode;

        return;
      }

      stdout(
        `✓ ${stepName} (prompt · ${scenario === "mock" ? "mock" : flags.model}, active ${formatMs(step1Result.activeExecutionMs)}, wait ${formatMs(step1Result.humanWaitMs)})`
      );

      // Step 2: Command Step printing output cleanly
      const step2Name = "print-result";
      const step2Started = Date.now();
      startSpinner(`${step2Name}: $ printf ...`);

      const compactReply = step1Result.responseText
        .replace(/\s+/gu, " ")
        .slice(0, 220);

      const cmdProc = Bun.spawn(
        [
          "sh",
          "-c",
          'printf "Step 2 shell output -> %s\\n" "$STEP1_SUMMARY"',
        ],
        {
          cwd,
          env: {
            ...process.env,
            STEP1_SUMMARY: compactReply || "(empty response)",
          },
          stdout: "pipe",
          stderr: "pipe",
        }
      );

      const cmdStdout = await new Response(cmdProc.stdout).text();
      await cmdProc.exited;
      const step2Duration = Date.now() - step2Started;
      pauseSpinner();

      stdout(`✓ ${step2Name} (command, ${formatMs(step2Duration)})`);
      stdout("");
      stdout("Step 2 Output:");
      stdout(`  ${cmdStdout.trim()}`);
      stdout("");
      stdout("─── Prototype State Summary ────────────────────────────────");
      stdout(`  status:            succeeded`);
      stdout(`  engine:            ${engine}`);
      stdout(`  sessionId:         ${step1Result.sessionId ?? "(none)"}`);
      stdout(`  stopReason:        ${step1Result.stopReason ?? "(none)"}`);
      stdout(
        `  timing:            active=${formatMs(step1Result.activeExecutionMs)} / timeout=${timeoutSeconds}s | humanWait=${formatMs(step1Result.humanWaitMs)}`
      );
      stdout(`  exchanges:         ${exchanges.length} round(s)`);

      for (const ex of exchanges) {
        stdout(`    round ${ex.round} wire:   ${JSON.stringify(ex.wireReply)}`);
      }

      stdout("  step1Response:");

      for (const line of step1Result.responseText.split("\n")) {
        stdout(`    | ${line}`);
      }

      stdout("────────────────────────────────────────────────────────────");
    } finally {
      pauseSpinner();
      twoStage.dispose();
    }
  },
});

const cli = await createCLI({
  name: "agent-questions-prototype",
  version: "0.0.0",
  description: "Throwaway prototype for #143 (agy acp + inline Bunli prompts)",
  plugins: [],
});

cli.command(runCommand);

await cli.run(["run"]);

// Observe whether @bunli/core overwrote process.exitCode back to 0 on SIGINT/PromptCancelledError:
if (desiredExitCode !== 0 && process.exitCode !== desiredExitCode) {
  process.stderr.write(
    `\n[prototype note] @bunli/core overwrote process.exitCode (${desiredExitCode} -> ${String(process.exitCode)}); restoring ${desiredExitCode}.\n`
  );
  process.exitCode = desiredExitCode;
}
