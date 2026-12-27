import { emitKeypressEvents } from "node:readline";

import { encodeAskQuestionWireResponse } from "./ask-question.ts";
import type {
  AskQuestionAnswerInput,
  AskQuestionWireResponse,
  ParsedAskQuestion,
} from "./ask-question.ts";
import type { SecretRedactor } from "./redaction.ts";

const HIDE_CURSOR = "\u001B[?25l";
const SHOW_CURSOR = "\u001B[?25h";
const CLEAR_TO_END = "\u001B[J";
const ANSI_CYAN = "\u001B[36m";
const ANSI_GREEN = "\u001B[32m";
const ANSI_BOLD = "\u001B[1m";
const ANSI_DIM = "\u001B[90m";
const ANSI_RESET = "\u001B[0m";

const NEWLINE_PATTERN = /\r?\n/gu;

export interface RawTtyInputStream extends NodeJS.ReadableStream {
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => void;
  resume: () => this;
  pause: () => this;
}

export interface RawTtyOutputStream {
  write: (chunk: string) => boolean;
}

export type AgentQuestionCancelReason = "ctrl-c" | "escape" | "abort";

export type PromptAgentQuestionsResult =
  | {
      status: "completed";
      answers: AskQuestionAnswerInput[];
      wireResponse: AskQuestionWireResponse;
      scrollbackLines: string[];
    }
  | {
      status: "cancelled";
      reason: AgentQuestionCancelReason;
    };

export interface PromptAgentQuestionsOptions {
  questions: readonly ParsedAskQuestion[];
  stdin?: RawTtyInputStream;
  stdout?: RawTtyOutputStream;
  signal?: AbortSignal;
  redactor?: SecretRedactor;
}

interface KeypressEvent {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
}

type KeyReadResult = { kind: "key"; key: KeypressEvent } | { kind: "abort" };

type PromptOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; reason: AgentQuestionCancelReason };

interface PromptIo {
  stdout: RawTtyOutputStream;
  readKey: () => Promise<KeyReadResult>;
  redactor?: SecretRedactor;
}

interface QuestionPromptContext {
  question: ParsedAskQuestion;
  prefix: string;
  io: PromptIo;
}

type SingleSelectItem =
  | { kind: "option"; label: string; constValue: string }
  | { kind: "other"; label: string }
  | { kind: "skip"; label: string };

type MultiSelectItem =
  | { kind: "option"; label: string; constValue: string }
  | { kind: "other"; label: string };

const sanitizeSingleLine = (text: string): string =>
  text.replace(NEWLINE_PATTERN, " ");

const redactText = (text: string, redactor?: SecretRedactor): string =>
  redactor === undefined ? text : redactor.redact(text);

const formatDisplayText = (text: string, redactor?: SecretRedactor): string =>
  sanitizeSingleLine(redactText(text, redactor));

const getCancelReason = (
  key: KeypressEvent
): AgentQuestionCancelReason | null => {
  if (key.sequence === "\u0003" || (key.ctrl === true && key.name === "c")) {
    return "ctrl-c";
  }

  if (key.name === "escape" || key.sequence === "\u001B") {
    return "escape";
  }

  return null;
};

const renderBlock = (
  stdout: RawTtyOutputStream,
  lines: readonly string[],
  prevLines: number
): number => {
  if (prevLines > 0) {
    stdout.write(`\u001B[${prevLines}A${CLEAR_TO_END}`);
  }

  stdout.write(`${lines.join("\n")}\n`);

  return lines.length;
};

const clearBlock = (stdout: RawTtyOutputStream, prevLines: number): void => {
  if (prevLines > 0) {
    stdout.write(`\u001B[${prevLines}A${CLEAR_TO_END}`);
  }
};

const readKeyOrCancel = async (
  io: PromptIo,
  prevLines: number
): Promise<PromptOutcome<KeypressEvent>> => {
  const next = await io.readKey();

  if (next.kind === "abort") {
    clearBlock(io.stdout, prevLines);

    return { ok: false, reason: "abort" };
  }

  const cancelReason = getCancelReason(next.key);

  if (cancelReason !== null) {
    clearBlock(io.stdout, prevLines);

    return { ok: false, reason: cancelReason };
  }

  return { ok: true, value: next.key };
};

const moveListCursor = (
  cursor: number,
  key: KeypressEvent,
  itemCount: number
): number | null => {
  if (key.name === "up" || key.name === "k") {
    return (cursor - 1 + itemCount) % itemCount;
  }

  if (key.name === "down" || key.name === "j") {
    return (cursor + 1) % itemCount;
  }

  return null;
};

interface QuestionPromptValue {
  answer: AskQuestionAnswerInput;
  scrollbackLine: string;
}

const buildSkippedQuestionResult = (
  question: ParsedAskQuestion,
  displayPrompt: string
): QuestionPromptValue => ({
  answer: { status: "skipped", question },
  scrollbackLine: `  Q${question.index}: ${displayPrompt} -> (skipped)`,
});

const buildBaseSelectItems = (
  question: ParsedAskQuestion,
  redactor?: SecretRedactor
): MultiSelectItem[] => [
  ...question.options.map((opt) => ({
    kind: "option" as const,
    label: formatDisplayText(opt.title, redactor),
    constValue: opt.constValue,
  })),
  ...(question.otherKey === null
    ? []
    : [{ kind: "other" as const, label: "Other (free text)" }]),
];

const runSingleSelectPicker = async (params: {
  message: string;
  items: readonly SingleSelectItem[];
  io: PromptIo;
}): Promise<PromptOutcome<SingleSelectItem>> => {
  const { message, items, io } = params;
  let cursor = 0;
  let prevLines = 0;

  io.stdout.write(HIDE_CURSOR);

  const draw = (): void => {
    const lines = [
      `${ANSI_CYAN}?${ANSI_RESET} ${ANSI_BOLD}${message}${ANSI_RESET}`,
      `${ANSI_DIM}  Up/Down move • Enter select • Esc/Ctrl+C cancel${ANSI_RESET}`,
      ...items.map((item, idx) =>
        idx === cursor
          ? `  ${ANSI_CYAN}❯ ${idx + 1}. ${item.label}${ANSI_RESET}`
          : `    ${ANSI_DIM}${idx + 1}.${ANSI_RESET} ${item.label}`
      ),
    ];

    prevLines = renderBlock(io.stdout, lines, prevLines);
  };

  draw();

  while (true) {
    // oxlint-disable-next-line no-await-in-loop -- Interactive single-select reads keypresses sequentially.
    const next = await readKeyOrCancel(io, prevLines);

    if (!next.ok) {
      return next;
    }

    const nextCursor = moveListCursor(cursor, next.value, items.length);

    if (nextCursor !== null) {
      cursor = nextCursor;
      draw();
    } else if (next.value.name === "return" || next.value.name === "enter") {
      clearBlock(io.stdout, prevLines);

      const chosen = items[cursor];

      if (chosen !== undefined) {
        return { ok: true, value: chosen };
      }
    }
  }
};

const runMultiSelectPicker = async (params: {
  message: string;
  items: readonly MultiSelectItem[];
  io: PromptIo;
}): Promise<PromptOutcome<MultiSelectItem[]>> => {
  const { message, items, io } = params;
  let cursor = 0;
  const selectedIndices = new Set<number>();
  let prevLines = 0;

  io.stdout.write(HIDE_CURSOR);

  const draw = (): void => {
    const lines = [
      `${ANSI_CYAN}?${ANSI_RESET} ${ANSI_BOLD}${message}${ANSI_RESET}`,
      `${ANSI_DIM}  Up/Down move • Space toggle • Enter submit (0 = skip) • Esc/Ctrl+C cancel${ANSI_RESET}`,
      ...items.map((item, idx) => {
        const box = selectedIndices.has(idx)
          ? `${ANSI_GREEN}[x]${ANSI_RESET}`
          : `${ANSI_DIM}[ ]${ANSI_RESET}`;

        const pointer = idx === cursor ? `${ANSI_CYAN}❯${ANSI_RESET}` : " ";

        return `  ${pointer} ${box} ${item.label}`;
      }),
    ];

    prevLines = renderBlock(io.stdout, lines, prevLines);
  };

  draw();

  while (true) {
    // oxlint-disable-next-line no-await-in-loop -- Interactive multi-select reads keypresses sequentially.
    const next = await readKeyOrCancel(io, prevLines);

    if (!next.ok) {
      return next;
    }

    const nextCursor = moveListCursor(cursor, next.value, items.length);

    if (nextCursor !== null) {
      cursor = nextCursor;
      draw();
    } else if (next.value.name === "space") {
      if (selectedIndices.has(cursor)) {
        selectedIndices.delete(cursor);
      } else {
        selectedIndices.add(cursor);
      }

      draw();
    } else if (next.value.name === "return" || next.value.name === "enter") {
      clearBlock(io.stdout, prevLines);

      const chosen: MultiSelectItem[] = [];

      for (const [idx, item] of items.entries()) {
        if (selectedIndices.has(idx)) {
          chosen.push(item);
        }
      }

      return { ok: true, value: chosen };
    }
  }
};

const runFreeTextPrompt = async (params: {
  message: string;
  placeholder: string;
  io: PromptIo;
}): Promise<PromptOutcome<string>> => {
  const { message, placeholder, io } = params;
  let buffer = "";
  let prevLines = 0;

  io.stdout.write(SHOW_CURSOR);

  const draw = (): void => {
    const display =
      buffer.length > 0
        ? formatDisplayText(buffer, io.redactor)
        : `${ANSI_DIM}${placeholder}${ANSI_RESET}`;

    const lines = [
      `${ANSI_CYAN}?${ANSI_RESET} ${ANSI_BOLD}${message}${ANSI_RESET}`,
      `  ${ANSI_CYAN}❯${ANSI_RESET} ${display}`,
    ];

    prevLines = renderBlock(io.stdout, lines, prevLines);
  };

  draw();

  while (true) {
    // oxlint-disable-next-line no-await-in-loop -- Interactive free-text prompt reads keypresses sequentially.
    const next = await readKeyOrCancel(io, prevLines);

    if (!next.ok) {
      return next;
    }

    if (next.value.name === "return" || next.value.name === "enter") {
      clearBlock(io.stdout, prevLines);

      return { ok: true, value: buffer.trim() };
    }

    if (next.value.name === "backspace") {
      buffer = buffer.slice(0, -1);
      draw();
    } else if (
      next.value.sequence !== undefined &&
      next.value.ctrl !== true &&
      next.value.meta !== true &&
      next.value.sequence >= " "
    ) {
      buffer += next.value.sequence;
      draw();
    }
  }
};

const promptSingleQuestion = async (
  ctx: QuestionPromptContext
): Promise<PromptOutcome<QuestionPromptValue>> => {
  const { question, prefix, io } = ctx;
  const displayPrompt = formatDisplayText(question.prompt, io.redactor);

  const items: SingleSelectItem[] = [
    ...buildBaseSelectItems(question, io.redactor),
    { kind: "skip" as const, label: "Skip" },
  ];

  const picked = await runSingleSelectPicker({
    message: `${prefix}${displayPrompt}`,
    items,
    io,
  });

  if (!picked.ok) {
    return picked;
  }

  if (picked.value.kind === "skip") {
    return {
      ok: true,
      value: buildSkippedQuestionResult(question, displayPrompt),
    };
  }

  if (picked.value.kind === "other") {
    const entered = await runFreeTextPrompt({
      message: `${prefix}${displayPrompt} (Other)`,
      placeholder: "Type your answer...",
      io,
    });

    if (!entered.ok) {
      return entered;
    }

    if (entered.value.length === 0) {
      return {
        ok: true,
        value: buildSkippedQuestionResult(question, displayPrompt),
      };
    }

    const displayOther = formatDisplayText(entered.value, io.redactor);

    return {
      ok: true,
      value: {
        answer: {
          status: "answered",
          question,
          selectedConstValues: [],
          otherText: entered.value,
        },
        scrollbackLine: `  Q${question.index}: ${displayPrompt} -> ${displayOther}`,
      },
    };
  }

  return {
    ok: true,
    value: {
      answer: {
        status: "answered",
        question,
        selectedConstValues: [picked.value.constValue],
        otherText: null,
      },
      scrollbackLine: `  Q${question.index}: ${displayPrompt} -> ${picked.value.label}`,
    },
  };
};

const promptMultiQuestion = async (
  ctx: QuestionPromptContext
): Promise<PromptOutcome<QuestionPromptValue>> => {
  const { question, prefix, io } = ctx;
  const displayPrompt = formatDisplayText(question.prompt, io.redactor);
  const items = buildBaseSelectItems(question, io.redactor);

  const picked = await runMultiSelectPicker({
    message: `${prefix}${displayPrompt}`,
    items,
    io,
  });

  if (!picked.ok) {
    return picked;
  }

  const selectedConstValues: string[] = [];
  const selectedLabels: string[] = [];
  let wantsOther = false;

  for (const item of picked.value) {
    if (item.kind === "other") {
      wantsOther = true;
    } else {
      selectedConstValues.push(item.constValue);
      selectedLabels.push(item.label);
    }
  }

  let otherText: string | null = null;

  if (wantsOther) {
    const entered = await runFreeTextPrompt({
      message: `${prefix}${displayPrompt} (Other)`,
      placeholder: "Type additional write-in answer...",
      io,
    });

    if (!entered.ok) {
      return entered;
    }

    if (entered.value.length > 0) {
      otherText = entered.value;
      selectedLabels.push(formatDisplayText(entered.value, io.redactor));
    }
  }

  if (selectedConstValues.length === 0 && otherText === null) {
    return {
      ok: true,
      value: buildSkippedQuestionResult(question, displayPrompt),
    };
  }

  return {
    ok: true,
    value: {
      answer: {
        status: "answered",
        question,
        selectedConstValues,
        otherText,
      },
      scrollbackLine: `  Q${question.index}: ${displayPrompt} -> ${selectedLabels.join(", ")}`,
    },
  };
};

const withRawTtySession = async <T>(
  params: {
    stdin: RawTtyInputStream;
    stdout: RawTtyOutputStream;
    signal?: AbortSignal;
  },
  run: (readKey: () => Promise<KeyReadResult>) => Promise<T>
): Promise<T> => {
  const { stdin, stdout, signal } = params;

  emitKeypressEvents(stdin);

  const wasRaw = Boolean(stdin.isRaw);

  stdin.setRawMode?.(true);
  stdin.resume();

  const queue: KeyReadResult[] = [];
  let pendingResolve: ((item: KeyReadResult) => void) | null = null;

  const push = (item: KeyReadResult): void => {
    if (pendingResolve !== null) {
      const resolve = pendingResolve;
      pendingResolve = null;
      resolve(item);

      return;
    }

    queue.push(item);
  };

  const onKeypress = (
    sequence: string | undefined,
    key: KeypressEvent | undefined
  ): void => {
    push({
      kind: "key",
      key: {
        ...key,
        sequence: key?.sequence ?? sequence,
      },
    });
  };

  const onAbort = (): void => {
    push({ kind: "abort" });
  };

  const onStreamEnded = (): void => {
    push({ kind: "abort" });
  };

  stdin.on("keypress", onKeypress);
  stdin.on("end", onStreamEnded);
  stdin.on("close", onStreamEnded);
  signal?.addEventListener("abort", onAbort, { once: true });

  const readKey = async (): Promise<KeyReadResult> => {
    const queued = queue.shift();

    if (queued !== undefined) {
      return queued;
    }

    if (signal?.aborted === true) {
      return { kind: "abort" };
    }

    const { promise, resolve } = Promise.withResolvers<KeyReadResult>();
    pendingResolve = resolve;

    return await promise;
  };

  try {
    return await run(readKey);
  } finally {
    stdin.off("keypress", onKeypress);
    stdin.off("end", onStreamEnded);
    stdin.off("close", onStreamEnded);
    signal?.removeEventListener("abort", onAbort);
    stdout.write(SHOW_CURSOR);
    stdin.setRawMode?.(wasRaw);

    if (!wasRaw) {
      stdin.pause();
    }
  }
};

export const promptAgentQuestions = async (
  options: PromptAgentQuestionsOptions
): Promise<PromptAgentQuestionsResult> => {
  const { questions, signal, redactor } = options;

  if (signal?.aborted === true) {
    return { status: "cancelled", reason: "abort" };
  }

  if (questions.length === 0) {
    return {
      status: "completed",
      answers: [],
      wireResponse: { action: "decline" },
      scrollbackLines: [],
    };
  }

  const stdin: RawTtyInputStream = options.stdin ?? process.stdin;
  const stdout: RawTtyOutputStream = options.stdout ?? process.stdout;
  const total = questions.length;

  return await withRawTtySession(
    { stdin, stdout, signal },
    async (readKey): Promise<PromptAgentQuestionsResult> => {
      const answers: AskQuestionAnswerInput[] = [];
      const scrollbackLines: string[] = [];

      const io: PromptIo = { stdout, readKey, redactor };

      for (const [idx, question] of questions.entries()) {
        const prefix = total > 1 ? `[${idx + 1}/${total}] ` : "";
        const ctx: QuestionPromptContext = { question, prefix, io };

        const promptPromise =
          question.selectionMode === "single"
            ? promptSingleQuestion(ctx)
            : promptMultiQuestion(ctx);

        // oxlint-disable-next-line no-await-in-loop -- Multi-question [1/N] walkthrough prompts the user sequentially.
        const outcome = await promptPromise;

        if (!outcome.ok) {
          return { status: "cancelled", reason: outcome.reason };
        }

        answers.push(outcome.value.answer);
        scrollbackLines.push(outcome.value.scrollbackLine);
        stdout.write(`${outcome.value.scrollbackLine}\n`);
      }

      return {
        status: "completed",
        answers,
        wireResponse: encodeAskQuestionWireResponse(answers),
        scrollbackLines,
      };
    }
  );
};
