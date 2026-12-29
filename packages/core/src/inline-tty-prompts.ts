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
const ESCAPE_KEY = "\u001B";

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

export interface InlineTtyConfirmPrompt {
  confirm: (
    message: string,
    options?: { default?: boolean }
  ) => Promise<boolean>;
  withSignal: (signal: AbortSignal) => InlineTtyConfirmPrompt;
}

const sanitizeSingleLine = (text: string): string =>
  text.replace(NEWLINE_PATTERN, " ");

const isCancelKey = (key: KeypressEvent): boolean =>
  key.sequence === CTRL_C ||
  (key.ctrl === true && key.name === "c") ||
  key.name === "escape" ||
  key.sequence === ESCAPE_KEY;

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
  if (
    key.name === "return" ||
    key.name === "enter" ||
    key.sequence === "\r" ||
    key.sequence === "\n"
  ) {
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

      const promptLine = `${ANSI_CYAN}?${ANSI_RESET} ${ANSI_BOLD}${sanitizedMessage}${ANSI_RESET} ${ANSI_DIM}${indicator}${ANSI_RESET}`;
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

          const answerLabel = decision ? "Yes" : "No";
          stdout.write(
            `${ANSI_CYAN}?${ANSI_RESET} ${ANSI_BOLD}${sanitizedMessage}${ANSI_RESET} ${ANSI_DIM}${answerLabel}${ANSI_RESET}\n`
          );

          return decision;
        }
      }
    }
  );
};

export const createInlineTtyPrompts = (
  ioOptions: InlineTtyPromptIoOptions = {}
): InlineTtyConfirmPrompt => ({
  confirm: async (message, options) =>
    await inlineConfirm(message, {
      default: options?.default,
      stdin: ioOptions.stdin,
      stdout: ioOptions.stdout,
      signal: ioOptions.signal,
    }),
  withSignal: (signal: AbortSignal): InlineTtyConfirmPrompt =>
    createInlineTtyPrompts({
      ...ioOptions,
      signal: mergeSignals(ioOptions.signal, signal),
    }),
});
