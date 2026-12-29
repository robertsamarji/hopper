import {
  ANSI_BOLD,
  ANSI_CYAN,
  ANSI_DIM,
  ANSI_RESET,
  HIDE_CURSOR,
  clearAnsiBlock,
  renderAnsiBlock,
  withRawTtySession,
} from "./raw-tty-session.ts";
import type {
  KeypressEvent,
  RawTtyInputStream,
  RawTtyOutputStream,
} from "./raw-tty-session.ts";

const NEWLINE_PATTERN = /\r?\n/gu;
const CTRL_C = "\u0003";
const CTRL_U = "\u0015";
const ESCAPE_KEY = "\u001B";
const BACKSPACE_DEL = "\u007F";
const BACKSPACE_BS = "\b";
const ASCII_PRINTABLE_MIN = 0x20;
const ASCII_DEL = 0x7f;
const C1_CONTROL_MIN = 0x80;
const C1_CONTROL_MAX = 0x9f;

const NON_PRINTABLE_KEY_NAMES = new Set<string>([
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "delete",
  "insert",
  "pageup",
  "pagedown",
  "tab",
  "clear",
  "escape",
  "f1",
  "f2",
  "f3",
  "f4",
  "f5",
  "f6",
  "f7",
  "f8",
  "f9",
  "f10",
  "f11",
  "f12",
]);

export class PromptCancelledError extends Error {
  constructor(message = "Prompt cancelled") {
    super(message);
    this.name = "PromptCancelledError";
  }
}

export const isPromptCancellationError = (error: Error): boolean =>
  error.name === "PromptCancelledError" || error.name === "AbortError";

export interface InlineTtyPromptIoOptions {
  stdin?: RawTtyInputStream;
  stdout?: RawTtyOutputStream;
  signal?: AbortSignal;
}

export interface InlineConfirmOptions extends InlineTtyPromptIoOptions {
  default?: boolean;
}

export interface InlineSelectOption<T = string> {
  label: string;
  value: T;
  hint?: string;
  disabled?: boolean;
}

export interface InlineSelectOptions<
  T = string,
> extends InlineTtyPromptIoOptions {
  options: readonly InlineSelectOption<T>[];
  default?: T;
}

export type InlinePasswordOptions = InlineTtyPromptIoOptions;

export interface InlineTtyPrompts {
  confirm: (
    message: string,
    options?: { default?: boolean }
  ) => Promise<boolean>;
  select: <T = string>(
    message: string,
    options: { options: readonly InlineSelectOption<T>[]; default?: T }
  ) => Promise<T>;
  password: (message: string) => Promise<string>;
  withSignal: (signal: AbortSignal) => InlineTtyPrompts;
}

const sanitizeSingleLine = (text: string): string =>
  text.replace(NEWLINE_PATTERN, " ");

const formatPromptPrefix = (sanitizedMessage: string): string =>
  `${ANSI_CYAN}?${ANSI_RESET} ${ANSI_BOLD}${sanitizedMessage}${ANSI_RESET}`;

const writeSettledPromptLine = (
  stdout: RawTtyOutputStream,
  sanitizedMessage: string,
  settledValue: string
): void => {
  stdout.write(
    `${formatPromptPrefix(sanitizedMessage)} ${ANSI_DIM}${settledValue}${ANSI_RESET}\n`
  );
};

const isCancelKey = (key: KeypressEvent): boolean =>
  key.sequence === CTRL_C ||
  (key.ctrl === true && key.name === "c") ||
  key.name === "escape" ||
  key.sequence === ESCAPE_KEY;

const isEnterKey = (key: KeypressEvent): boolean =>
  key.name === "return" ||
  key.name === "enter" ||
  key.sequence === "\r" ||
  key.sequence === "\n";

const isBackspaceKey = (key: KeypressEvent): boolean =>
  key.name === "backspace" ||
  key.sequence === BACKSPACE_DEL ||
  key.sequence === BACKSPACE_BS;

const isClearLineKey = (key: KeypressEvent): boolean =>
  key.sequence === CTRL_U || (key.ctrl === true && key.name === "u");

const isPrintableCodePoint = (char: string): boolean => {
  const codePoint = char.codePointAt(0);

  if (codePoint === undefined) {
    return false;
  }

  return (
    codePoint >= ASCII_PRINTABLE_MIN &&
    codePoint !== ASCII_DEL &&
    (codePoint < C1_CONTROL_MIN || codePoint > C1_CONTROL_MAX)
  );
};

const extractPrintableChars = (key: KeypressEvent): string[] => {
  if (key.ctrl === true || key.meta === true) {
    return [];
  }

  if (key.name !== undefined && NON_PRINTABLE_KEY_NAMES.has(key.name)) {
    return [];
  }

  const { sequence } = key;

  if (
    sequence === undefined ||
    sequence.length === 0 ||
    sequence.includes(ESCAPE_KEY)
  ) {
    return [];
  }

  const printable: string[] = [];

  for (const char of sequence) {
    if (isPrintableCodePoint(char)) {
      printable.push(char);
    }
  }

  return printable;
};

const mergeSignals = (
  first?: AbortSignal,
  second?: AbortSignal
): AbortSignal | undefined => {
  if (first !== undefined && second !== undefined) {
    return AbortSignal.any([first, second]);
  }

  return first ?? second;
};

const parseConfirmDecision = (
  key: KeypressEvent,
  defaultValue: boolean
): boolean | null => {
  if (isEnterKey(key)) {
    return defaultValue;
  }

  if (key.ctrl === true || key.meta === true) {
    return null;
  }

  if (key.name === "y" || key.sequence === "y" || key.sequence === "Y") {
    return true;
  }

  if (key.name === "n" || key.sequence === "n" || key.sequence === "N") {
    return false;
  }

  return null;
};

const resolveInitialSelectIndex = <T>(
  options: readonly InlineSelectOption<T>[],
  defaultValue: T | undefined
): number => {
  if (defaultValue !== undefined) {
    const defaultIndex = options.findIndex(
      (opt) => opt.disabled !== true && opt.value === defaultValue
    );

    if (defaultIndex !== -1) {
      return defaultIndex;
    }
  }

  return options.findIndex((opt) => opt.disabled !== true);
};

const parseSelectDirection = (key: KeypressEvent): -1 | 1 | null => {
  if (key.ctrl === true || key.meta === true) {
    return null;
  }

  if (key.name === "up" || key.name === "k" || key.sequence === "k") {
    return -1;
  }

  if (key.name === "down" || key.name === "j" || key.sequence === "j") {
    return 1;
  }

  return null;
};

const moveSelectCursor = <T>(
  options: readonly InlineSelectOption<T>[],
  currentIndex: number,
  direction: -1 | 1
): number => {
  const count = options.length;

  for (let step = 1; step <= count; step += 1) {
    const candidate = (currentIndex + direction * step + count) % count;

    if (options[candidate]?.disabled !== true) {
      return candidate;
    }
  }

  return currentIndex;
};

const formatSelectOptionLine = <T>(
  option: InlineSelectOption<T>,
  isSelected: boolean
): string => {
  const label = sanitizeSingleLine(option.label);

  const hintSuffix =
    option.hint !== undefined && option.hint.length > 0
      ? ` ${ANSI_DIM}${sanitizeSingleLine(option.hint)}${ANSI_RESET}`
      : "";

  if (option.disabled === true) {
    return `    ${ANSI_DIM}${label}${ANSI_RESET}${hintSuffix}`;
  }

  if (isSelected) {
    return `  ${ANSI_CYAN}❯ ${label}${ANSI_RESET}${hintSuffix}`;
  }

  return `    ${label}${hintSuffix}`;
};

export const inlineConfirm = async (
  message: string,
  options: InlineConfirmOptions = {}
): Promise<boolean> => {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const defaultValue = options.default ?? false;
  const { signal } = options;

  if (signal?.aborted === true) {
    throw new PromptCancelledError();
  }

  const sanitizedMessage = sanitizeSingleLine(message);
  const indicator = defaultValue ? "(Y/n)" : "(y/N)";

  return await withRawTtySession(
    { stdin, stdout, signal },
    async ({ readKey }) => {
      stdout.write(HIDE_CURSOR);

      const promptLine = `${formatPromptPrefix(sanitizedMessage)} ${ANSI_DIM}${indicator}${ANSI_RESET}`;
      const prevLines = renderAnsiBlock(stdout, [promptLine], 0);

      while (true) {
        // oxlint-disable-next-line no-await-in-loop -- Interactive confirm reads keypresses sequentially.
        const next = await readKey();

        if (next.kind === "abort") {
          clearAnsiBlock(stdout, prevLines);
          throw new PromptCancelledError();
        }

        if (isCancelKey(next.key)) {
          clearAnsiBlock(stdout, prevLines);
          throw new PromptCancelledError();
        }

        const decision = parseConfirmDecision(next.key, defaultValue);

        if (decision !== null) {
          clearAnsiBlock(stdout, prevLines);
          writeSettledPromptLine(
            stdout,
            sanitizedMessage,
            decision ? "Yes" : "No"
          );

          return decision;
        }
      }
    }
  );
};

export const inlineSelect = async <T = string>(
  message: string,
  options: InlineSelectOptions<T>
): Promise<T> => {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const { signal } = options;

  if (signal?.aborted === true) {
    throw new PromptCancelledError();
  }

  if (options.options.length === 0) {
    throw new Error("Inline select prompt requires at least one option.");
  }

  const initialCursor = resolveInitialSelectIndex(
    options.options,
    options.default
  );

  if (initialCursor === -1) {
    throw new Error(
      "Inline select prompt requires at least one enabled option."
    );
  }

  const sanitizedMessage = sanitizeSingleLine(message);

  return await withRawTtySession(
    { stdin, stdout, signal },
    async ({ readKey }) => {
      let cursor = initialCursor;
      let prevLines = 0;

      stdout.write(HIDE_CURSOR);

      const draw = (): void => {
        const lines = [
          formatPromptPrefix(sanitizedMessage),
          `${ANSI_DIM}  Up/Down move • Enter select • Esc/Ctrl+C cancel${ANSI_RESET}`,
          ...options.options.map((opt, idx) =>
            formatSelectOptionLine(opt, idx === cursor)
          ),
        ];

        prevLines = renderAnsiBlock(stdout, lines, prevLines);
      };

      draw();

      while (true) {
        // oxlint-disable-next-line no-await-in-loop -- Interactive select reads keypresses sequentially.
        const next = await readKey();

        if (next.kind === "abort" || isCancelKey(next.key)) {
          clearAnsiBlock(stdout, prevLines);
          throw new PromptCancelledError();
        }

        const direction = parseSelectDirection(next.key);

        if (direction !== null) {
          cursor = moveSelectCursor(options.options, cursor, direction);
          draw();
          continue;
        }

        if (isEnterKey(next.key)) {
          const chosen = options.options[cursor];

          if (chosen !== undefined && chosen.disabled !== true) {
            clearAnsiBlock(stdout, prevLines);
            writeSettledPromptLine(
              stdout,
              sanitizedMessage,
              sanitizeSingleLine(chosen.label)
            );

            return chosen.value;
          }
        }
      }
    }
  );
};

export const inlinePassword = async (
  message: string,
  options: InlinePasswordOptions = {}
): Promise<string> => {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const { signal } = options;

  if (signal?.aborted === true) {
    throw new PromptCancelledError();
  }

  const sanitizedMessage = sanitizeSingleLine(message);

  return await withRawTtySession(
    { stdin, stdout, signal },
    async ({ readKey }) => {
      const chars: string[] = [];
      let prevLines = 0;

      stdout.write(HIDE_CURSOR);

      const draw = (): void => {
        const mask = "*".repeat(chars.length);
        const promptLine = `${formatPromptPrefix(sanitizedMessage)} ${mask}`;
        prevLines = renderAnsiBlock(stdout, [promptLine], prevLines);
      };

      draw();

      while (true) {
        // oxlint-disable-next-line no-await-in-loop -- Interactive password reads keypresses sequentially.
        const next = await readKey();

        if (next.kind === "abort" || isCancelKey(next.key)) {
          clearAnsiBlock(stdout, prevLines);
          throw new PromptCancelledError();
        }

        if (isEnterKey(next.key)) {
          clearAnsiBlock(stdout, prevLines);
          writeSettledPromptLine(stdout, sanitizedMessage, "(hidden)");

          return chars.join("");
        }

        if (isBackspaceKey(next.key)) {
          if (chars.length > 0) {
            chars.pop();
            draw();
          }

          continue;
        }

        if (isClearLineKey(next.key)) {
          if (chars.length > 0) {
            chars.length = 0;
            draw();
          }

          continue;
        }

        const printable = extractPrintableChars(next.key);

        if (printable.length > 0) {
          chars.push(...printable);
          draw();
        }
      }
    }
  );
};

export const createInlineTtyPrompts = (
  ioOptions: InlineTtyPromptIoOptions = {}
): InlineTtyPrompts => ({
  confirm: async (message, options) =>
    await inlineConfirm(message, {
      default: options?.default,
      stdin: ioOptions.stdin,
      stdout: ioOptions.stdout,
      signal: ioOptions.signal,
    }),
  select: async (message, options) =>
    await inlineSelect(message, {
      options: options.options,
      default: options.default,
      stdin: ioOptions.stdin,
      stdout: ioOptions.stdout,
      signal: ioOptions.signal,
    }),
  password: async (message) =>
    await inlinePassword(message, {
      stdin: ioOptions.stdin,
      stdout: ioOptions.stdout,
      signal: ioOptions.signal,
    }),
  withSignal: (signal: AbortSignal): InlineTtyPrompts =>
    createInlineTtyPrompts({
      ...ioOptions,
      signal: mergeSignals(ioOptions.signal, signal),
    }),
});
