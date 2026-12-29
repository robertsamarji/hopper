import type {
  AgentQuestion,
  AgentQuestionAnswer,
} from "./agy-turn-transport.ts";
import {
  ANSI_BOLD,
  ANSI_CYAN,
  ANSI_DIM,
  ANSI_GREEN,
  ANSI_RESET,
  HIDE_CURSOR,
  SHOW_CURSOR,
  clearAnsiBlock,
  renderAnsiBlock,
  withRawTtySession,
} from "./raw-tty-session.ts";
import type {
  KeyReadResult,
  KeypressEvent,
  RawTtyInputStream,
  RawTtyOutputStream,
} from "./raw-tty-session.ts";
import type { SecretRedactor } from "./redaction.ts";

export type {
  RawTtyInputStream,
  RawTtyOutputStream,
} from "./raw-tty-session.ts";

const NEWLINE_PATTERN = /\r?\n/gu;

export type AgentQuestionCancelReason = "ctrl-c" | "escape" | "abort";

export type PromptAgentQuestionsResult =
  | {
      status: "completed";
      answers: AgentQuestionAnswer[];
      scrollbackLines: string[];
    }
  | {
      status: "cancelled";
      reason: AgentQuestionCancelReason;
    };

export interface PromptAgentQuestionsOptions {
  questions: readonly AgentQuestion[];
  stdin?: RawTtyInputStream;
  stdout?: RawTtyOutputStream;
  signal?: AbortSignal;
  redactor?: SecretRedactor;
}

type PromptOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; reason: AgentQuestionCancelReason };

interface PromptIo {
  stdout: RawTtyOutputStream;
  readKey: () => Promise<KeyReadResult>;
  redactor?: SecretRedactor;
}

interface QuestionPromptContext {
  question: AgentQuestion;
  prefix: string;
  io: PromptIo;
}

type SingleSelectItem =
  | { kind: "option"; label: string; value: string }
  | { kind: "other"; label: string }
  | { kind: "skip"; label: string };

type MultiSelectItem =
  | { kind: "option"; label: string; value: string }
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

const readKeyOrCancel = async (
  io: PromptIo,
  prevLines: number
): Promise<PromptOutcome<KeypressEvent>> => {
  const next = await io.readKey();

  if (next.kind === "abort") {
    clearAnsiBlock(io.stdout, prevLines);

    return { ok: false, reason: "abort" };
  }

  const cancelReason = getCancelReason(next.key);

  if (cancelReason !== null) {
    clearAnsiBlock(io.stdout, prevLines);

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
  answer: AgentQuestionAnswer;
  scrollbackLine: string;
}

const buildSkippedQuestionResult = (
  question: AgentQuestion,
  displayPrompt: string
): QuestionPromptValue => ({
  answer: { status: "skipped", questionIndex: question.index },
  scrollbackLine: `  Q${question.index}: ${displayPrompt} -> (skipped)`,
});

const buildBaseSelectItems = (
  question: AgentQuestion,
  redactor?: SecretRedactor
): MultiSelectItem[] => [
  ...question.options.map((opt) => ({
    kind: "option" as const,
    label: formatDisplayText(opt.title, redactor),
    value: opt.value,
  })),
  ...(question.allowOther
    ? [{ kind: "other" as const, label: "Other (free text)" }]
    : []),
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

    prevLines = renderAnsiBlock(io.stdout, lines, prevLines);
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
      clearAnsiBlock(io.stdout, prevLines);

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

    prevLines = renderAnsiBlock(io.stdout, lines, prevLines);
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
      clearAnsiBlock(io.stdout, prevLines);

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

    prevLines = renderAnsiBlock(io.stdout, lines, prevLines);
  };

  draw();

  while (true) {
    // oxlint-disable-next-line no-await-in-loop -- Interactive free-text prompt reads keypresses sequentially.
    const next = await readKeyOrCancel(io, prevLines);

    if (!next.ok) {
      return next;
    }

    if (next.value.name === "return" || next.value.name === "enter") {
      clearAnsiBlock(io.stdout, prevLines);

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
          questionIndex: question.index,
          selectedValues: [],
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
        questionIndex: question.index,
        selectedValues: [picked.value.value],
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

  const selectedValues: string[] = [];
  const selectedLabels: string[] = [];
  let wantsOther = false;

  for (const item of picked.value) {
    if (item.kind === "other") {
      wantsOther = true;
    } else {
      selectedValues.push(item.value);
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

  if (selectedValues.length === 0 && otherText === null) {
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
        questionIndex: question.index,
        selectedValues,
        otherText,
      },
      scrollbackLine: `  Q${question.index}: ${displayPrompt} -> ${selectedLabels.join(", ")}`,
    },
  };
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
      scrollbackLines: [],
    };
  }

  const stdin: RawTtyInputStream = options.stdin ?? process.stdin;
  const stdout: RawTtyOutputStream = options.stdout ?? process.stdout;
  const total = questions.length;

  return await withRawTtySession(
    { stdin, stdout, signal },
    async ({ readKey }): Promise<PromptAgentQuestionsResult> => {
      const answers: AgentQuestionAnswer[] = [];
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
        scrollbackLines,
      };
    }
  );
};
