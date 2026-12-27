import { describe, expect, it } from "bun:test";
import { PassThrough } from "node:stream";

import { promptAgentQuestions } from "./agent-question-prompt.ts";
import type {
  RawTtyInputStream,
  RawTtyOutputStream,
} from "./agent-question-prompt.ts";
import type { ParsedAskQuestion } from "./ask-question.ts";
import { createSecretRedactor } from "./redaction.ts";

interface VirtualTty {
  stdin: RawTtyInputStream & PassThrough;
  stdout: RawTtyOutputStream;
  getOutput: () => string;
  rawModeHistory: boolean[];
  pauseCount: () => number;
  resumeCount: () => number;
}

const createVirtualTty = (initialIsRaw = false): VirtualTty => {
  const passThrough = new PassThrough();
  const rawModeHistory: boolean[] = [];
  let isRaw = initialIsRaw;
  let paused = 0;
  let resumed = 0;

  const originalPause = passThrough.pause.bind(passThrough);
  const originalResume = passThrough.resume.bind(passThrough);

  const stdin = Object.assign(passThrough, {
    get isRaw(): boolean {
      return isRaw;
    },
    set isRaw(value: boolean) {
      isRaw = value;
    },
    setRawMode(mode: boolean): void {
      isRaw = mode;
      rawModeHistory.push(mode);
    },
    pause(): PassThrough {
      paused += 1;

      return originalPause();
    },
    resume(): PassThrough {
      resumed += 1;

      return originalResume();
    },
  });

  const chunks: string[] = [];

  const stdout: RawTtyOutputStream = {
    write(chunk: string): boolean {
      chunks.push(chunk);

      return true;
    },
  };

  return {
    stdin,
    stdout,
    getOutput: () => chunks.join(""),
    rawModeHistory,
    pauseCount: () => paused,
    resumeCount: () => resumed,
  };
};

const flushKeys = async (
  stream: PassThrough,
  keys: readonly string[],
  delayMs = 5
): Promise<void> => {
  for (const key of keys) {
    // oxlint-disable-next-line no-await-in-loop -- Keystrokes must be fed to the virtual TTY sequentially.
    await Bun.sleep(delayMs);
    stream.write(key);
  }
};

const SINGLE_QUESTION: ParsedAskQuestion = {
  index: 1,
  key: "q1",
  otherKey: "q1_other",
  prompt: "Choose a deployment target",
  selectionMode: "single",
  options: [
    { constValue: "staging", title: "Staging" },
    { constValue: "prod", title: "Production" },
  ],
};

const MULTI_QUESTION: ParsedAskQuestion = {
  index: 2,
  key: "q2",
  otherKey: "q2_other",
  prompt: "Select optional checks",
  selectionMode: "multi",
  options: [
    { constValue: "lint", title: "Lint" },
    { constValue: "e2e", title: "End-to-end tests" },
  ],
};

describe("promptAgentQuestions", () => {
  it("handles single-select navigation, erases ephemeral picker, writes concise redacted scrollback, and restores raw mode and cursor", async () => {
    const tty = createVirtualTty(false);
    const redactor = createSecretRedactor({ literals: ["secret_tok_123"] });

    const question: ParsedAskQuestion = {
      ...SINGLE_QUESTION,
      prompt: "Deploy with secret_tok_123?",
      options: [
        { constValue: "staging", title: "Staging" },
        { constValue: "prod", title: "Production (secret_tok_123)" },
      ],
    };

    const promptPromise = promptAgentQuestions({
      questions: [question],
      stdin: tty.stdin,
      stdout: tty.stdout,
      redactor,
    });

    // Move down to "Production" and press Enter
    await flushKeys(tty.stdin, ["\u001B[B", "\r"]);

    const result = await promptPromise;

    expect(result).toEqual({
      status: "completed",
      answers: [
        {
          status: "answered",
          question,
          selectedConstValues: ["prod"],
          otherText: null,
        },
      ],
      wireResponse: {
        action: "accept",
        content: {
          q1: "prod",
        },
      },
      scrollbackLines: [
        "  Q1: Deploy with [REDACTED]? -> Production ([REDACTED])",
      ],
    });

    const output = tty.getOutput();
    // Redacted in all terminal output
    expect(output).not.toContain("secret_tok_123");
    // Ephemeral picker erased via cursor-up + clear-to-end-of-screen (header + hint + 4 items = 6 lines)
    expect(output).toContain("\u001B[6A\u001B[J");
    // Final scrollback line written
    expect(output).toContain(
      "  Q1: Deploy with [REDACTED]? -> Production ([REDACTED])\n"
    );
    // Cursor hidden during picker and restored on exit
    expect(output).toContain("\u001B[?25l");
    expect(
      output.endsWith("\u001B[?25h") || output.includes("\u001B[?25h")
    ).toBe(true);
    // Raw mode enabled then restored to false
    expect(tty.rawModeHistory).toEqual([true, false]);
    expect(tty.stdin.isRaw).toBe(false);
    expect(tty.pauseCount()).toBeGreaterThanOrEqual(1);
  });

  it("supports single-select 'Other (free text)' write-in with backspace, verbatim wire value, and redacted scrollback", async () => {
    const tty = createVirtualTty(false);
    const redactor = createSecretRedactor({ literals: ["ghp_live_secret_99"] });

    const promptPromise = promptAgentQuestions({
      questions: [SINGLE_QUESTION],
      stdin: tty.stdin,
      stdout: tty.stdout,
      redactor,
    });

    // Move down twice to "Other (free text)", Enter, type text with typo + backspace, Enter
    await flushKeys(tty.stdin, [
      "\u001B[B",
      "\u001B[B",
      "\r",
      "canary ghp_live_secret_99x",
      "\u007F",
      "\r",
    ]);

    const result = await promptPromise;

    expect(result).toEqual({
      status: "completed",
      answers: [
        {
          status: "answered",
          question: SINGLE_QUESTION,
          selectedConstValues: [],
          otherText: "canary ghp_live_secret_99",
        },
      ],
      wireResponse: {
        action: "accept",
        content: {
          q1_other: "canary ghp_live_secret_99",
        },
      },
      scrollbackLines: [
        "  Q1: Choose a deployment target -> canary [REDACTED]",
      ],
    });

    const output = tty.getOutput();
    expect(output).not.toContain("ghp_live_secret_99");
    expect(output).toContain(
      "  Q1: Choose a deployment target -> canary [REDACTED]\n"
    );
  });

  it("handles explicit 'Skip' on single-select and omits 'Other (free text)' when otherKey is null", async () => {
    const tty = createVirtualTty(false);

    const questionWithoutOther: ParsedAskQuestion = {
      ...SINGLE_QUESTION,
      otherKey: null,
    };

    const promptPromise = promptAgentQuestions({
      questions: [questionWithoutOther],
      stdin: tty.stdin,
      stdout: tty.stdout,
    });

    // Options are: Staging (0), Production (1), Skip (2)
    await flushKeys(tty.stdin, ["\u001B[B", "\u001B[B", "\r"]);

    const result = await promptPromise;

    expect(result).toEqual({
      status: "completed",
      answers: [{ status: "skipped", question: questionWithoutOther }],
      wireResponse: { action: "decline" },
      scrollbackLines: ["  Q1: Choose a deployment target -> (skipped)"],
    });
    expect(tty.getOutput()).not.toContain("Other (free text)");
  });

  it("supports multi-select combining checkboxes and 'Other (free text)' write-in", async () => {
    const tty = createVirtualTty(false);

    const promptPromise = promptAgentQuestions({
      questions: [MULTI_QUESTION],
      stdin: tty.stdin,
      stdout: tty.stdout,
    });

    // Toggle Lint (0), move to End-to-end tests (1) & skip, move to Other (2) & toggle, Enter, type "Security scan", Enter
    await flushKeys(tty.stdin, [
      " ",
      "\u001B[B",
      "\u001B[B",
      " ",
      "\r",
      "Security scan",
      "\r",
    ]);

    const result = await promptPromise;

    expect(result).toEqual({
      status: "completed",
      answers: [
        {
          status: "answered",
          question: MULTI_QUESTION,
          selectedConstValues: ["lint"],
          otherText: "Security scan",
        },
      ],
      wireResponse: {
        action: "accept",
        content: {
          q2: ["lint"],
          q2_other: "Security scan",
        },
      },
      scrollbackLines: ["  Q2: Select optional checks -> Lint, Security scan"],
    });
  });

  it("skips a multi-select question when submitted with zero selections", async () => {
    const tty = createVirtualTty(false);

    const promptPromise = promptAgentQuestions({
      questions: [MULTI_QUESTION],
      stdin: tty.stdin,
      stdout: tty.stdout,
    });

    await flushKeys(tty.stdin, ["\r"]);

    const result = await promptPromise;

    expect(result).toEqual({
      status: "completed",
      answers: [{ status: "skipped", question: MULTI_QUESTION }],
      wireResponse: { action: "decline" },
      scrollbackLines: ["  Q2: Select optional checks -> (skipped)"],
    });
  });

  it("walks through multi-question [1/N] batches sequentially with partial-batch skip and no extra confirmation gate", async () => {
    const tty = createVirtualTty(false);

    const promptPromise = promptAgentQuestions({
      questions: [SINGLE_QUESTION, MULTI_QUESTION],
      stdin: tty.stdin,
      stdout: tty.stdout,
    });

    // Q1: select first option ("Staging") with Enter; Q2: submit zero selections with Enter (skip)
    await flushKeys(tty.stdin, ["\r", "\r"]);

    const result = await promptPromise;

    expect(result).toEqual({
      status: "completed",
      answers: [
        {
          status: "answered",
          question: SINGLE_QUESTION,
          selectedConstValues: ["staging"],
          otherText: null,
        },
        {
          status: "skipped",
          question: MULTI_QUESTION,
        },
      ],
      wireResponse: {
        action: "accept",
        content: {
          q1: "staging",
        },
      },
      scrollbackLines: [
        "  Q1: Choose a deployment target -> Staging",
        "  Q2: Select optional checks -> (skipped)",
      ],
    });

    const output = tty.getOutput();
    expect(output).toContain("[1/2] Choose a deployment target");
    expect(output).toContain("[2/2] Select optional checks");
    expect(output).toContain("  Q1: Choose a deployment target -> Staging\n");
    expect(output).toContain("  Q2: Select optional checks -> (skipped)\n");
  });

  it("cancels on raw-mode Ctrl+C (\\x03), erases picker, and restores raw mode and cursor visibility", async () => {
    const tty = createVirtualTty(false);

    const promptPromise = promptAgentQuestions({
      questions: [SINGLE_QUESTION],
      stdin: tty.stdin,
      stdout: tty.stdout,
    });

    await flushKeys(tty.stdin, ["\u0003"]);

    const result = await promptPromise;

    expect(result).toEqual({ status: "cancelled", reason: "ctrl-c" });
    expect(tty.rawModeHistory).toEqual([true, false]);
    expect(tty.stdin.isRaw).toBe(false);

    const output = tty.getOutput();
    expect(output).toContain("\u001B[6A\u001B[J");
    expect(output).toContain("\u001B[?25h");
    expect(output).not.toContain("-> (skipped)");
  });

  it("cancels on Esc (\\x1b) rather than skipping, restoring raw mode and cursor visibility", async () => {
    const tty = createVirtualTty(false);

    const promptPromise = promptAgentQuestions({
      questions: [SINGLE_QUESTION],
      stdin: tty.stdin,
      stdout: tty.stdout,
    });

    await flushKeys(tty.stdin, ["\u001B"]);

    const result = await promptPromise;

    expect(result).toEqual({ status: "cancelled", reason: "escape" });
    expect(tty.rawModeHistory).toEqual([true, false]);
    expect(tty.stdin.isRaw).toBe(false);

    const output = tty.getOutput();
    expect(output).toContain("\u001B[6A\u001B[J");
    expect(output).toContain("\u001B[?25h");
    expect(output).not.toContain("-> (skipped)");
  });

  it("cancels immediately on external AbortSignal (SIGINT/SIGTERM) and restores raw mode and cursor visibility", async () => {
    const tty = createVirtualTty(false);
    const controller = new AbortController();

    const promptPromise = promptAgentQuestions({
      questions: [MULTI_QUESTION],
      stdin: tty.stdin,
      stdout: tty.stdout,
      signal: controller.signal,
    });

    await Bun.sleep(10);
    controller.abort("SIGTERM");

    const result = await promptPromise;

    expect(result).toEqual({ status: "cancelled", reason: "abort" });
    expect(tty.rawModeHistory).toEqual([true, false]);
    expect(tty.stdin.isRaw).toBe(false);

    const output = tty.getOutput();
    expect(output).toContain("\u001B[5A\u001B[J");
    expect(output).toContain("\u001B[?25h");
  });

  it("returns cancelled immediately when AbortSignal is already aborted without entering raw mode", async () => {
    const tty = createVirtualTty(false);
    const controller = new AbortController();
    controller.abort("SIGINT");

    const result = await promptAgentQuestions({
      questions: [SINGLE_QUESTION],
      stdin: tty.stdin,
      stdout: tty.stdout,
      signal: controller.signal,
    });

    expect(result).toEqual({ status: "cancelled", reason: "abort" });
    expect(tty.rawModeHistory).toEqual([]);
    expect(tty.getOutput()).toBe("");
  });

  it("does not leak stream listeners across repeated prompts on the same stdin", async () => {
    const tty = createVirtualTty(false);
    const controller = new AbortController();

    // Run once to initialize readline's one-time emitKeypressEvents decoder
    const warmup = promptAgentQuestions({
      questions: [SINGLE_QUESTION],
      stdin: tty.stdin,
      stdout: tty.stdout,
      signal: controller.signal,
    });

    await flushKeys(tty.stdin, ["\r"]);
    await warmup;

    const baselineKeypress = tty.stdin.listenerCount("keypress");
    const baselineData = tty.stdin.listenerCount("data");
    const baselineEnd = tty.stdin.listenerCount("end");
    const baselineClose = tty.stdin.listenerCount("close");

    for (let round = 0; round < 5; round += 1) {
      const run = promptAgentQuestions({
        questions: [SINGLE_QUESTION],
        stdin: tty.stdin,
        stdout: tty.stdout,
        signal: controller.signal,
      });

      // oxlint-disable-next-line no-await-in-loop -- Repeated prompts on the same stdin must run sequentially.
      await flushKeys(tty.stdin, ["\r"]);

      // oxlint-disable-next-line no-await-in-loop -- Wait for each prompt round to complete before starting the next.
      const res = await run;
      expect(res.status).toBe("completed");
    }

    expect(tty.stdin.listenerCount("keypress")).toBe(baselineKeypress);
    expect(tty.stdin.listenerCount("data")).toBe(baselineData);
    expect(tty.stdin.listenerCount("end")).toBe(baselineEnd);
    expect(tty.stdin.listenerCount("close")).toBe(baselineClose);
    expect(baselineKeypress).toBe(0);
    expect(baselineEnd).toBe(0);
    expect(baselineClose).toBe(0);
  });
});
