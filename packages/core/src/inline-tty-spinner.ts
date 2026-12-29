import {
  ANSI_CYAN,
  ANSI_GREEN,
  ANSI_RESET,
  HIDE_CURSOR,
  SHOW_CURSOR,
} from "./raw-tty-session.ts";
import type { RawTtyOutputStream } from "./raw-tty-session.ts";

const BRAILLE_FRAMES = [
  "⠋",
  "⠙",
  "⠹",
  "⠸",
  "⠼",
  "⠴",
  "⠦",
  "⠧",
  "⠇",
  "⠏",
] as const;

const CLEAR_LINE = "\r\u001B[2K";
const DEFAULT_INTERVAL_MS = 80;
const DEFAULT_COLUMNS = 80;
const ANSI_RED = "\u001B[31m";
const ANSI_YELLOW = "\u001B[33m";
const LINE_BREAK_OR_TAB_PATTERN = /[\r\n\t]+/gu;

export interface InlineTtySpinner {
  start: (text?: string) => void;
  stop: (text?: string) => void;
  update: (text: string) => void;
  succeed: (text?: string) => void;
  fail: (text?: string) => void;
  warn: (text?: string) => void;
  info: (text?: string) => void;
}

export type InlineTtySpinnerFactory = (text?: string) => InlineTtySpinner;

export interface InlineTtySpinnerOutputStream extends RawTtyOutputStream {
  isTTY?: boolean;
  columns?: number;
}

export interface CreateInlineTtySpinnerFactoryOptions {
  stdout?: InlineTtySpinnerOutputStream;
  stderr?: RawTtyOutputStream;
  isTTY?: boolean;
  columns?: number;
  intervalMs?: number;
}

const sanitizeSingleLine = (text: string): string =>
  text.replace(LINE_BREAK_OR_TAB_PATTERN, " ");

const clipToWidth = (text: string, maxWidth: number): string => {
  if (maxWidth <= 0) {
    return "";
  }

  if (text.length <= maxWidth) {
    return text;
  }

  if (maxWidth === 1) {
    return text.slice(0, 1);
  }

  return `${text.slice(0, maxWidth - 1)}…`;
};

const formatSpinnerFrame = (
  frame: string,
  rawText: string,
  columns: number
): string => {
  const maxWidth = Math.max(1, columns - 1);
  const sanitized = sanitizeSingleLine(rawText);

  if (sanitized.length === 0 || maxWidth <= 2) {
    return `${ANSI_CYAN}${frame}${ANSI_RESET}`;
  }

  const clipped = clipToWidth(sanitized, maxWidth - 2);

  return `${ANSI_CYAN}${frame}${ANSI_RESET} ${clipped}`;
};

const formatSettledLine = (
  symbol: string,
  color: string,
  text: string,
  useAnsi: boolean
): string => {
  const styledSymbol = useAnsi ? `${color}${symbol}${ANSI_RESET}` : symbol;

  if (text.length === 0) {
    return `${styledSymbol}\n`;
  }

  return `${styledSymbol} ${text}\n`;
};

export const createInlineTtySpinnerFactory = (
  options: CreateInlineTtySpinnerFactoryOptions = {}
): InlineTtySpinnerFactory => {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? stdout;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;

  const isTtyEnabled = (): boolean => options.isTTY ?? stdout.isTTY === true;

  const resolveColumns = (): number =>
    options.columns ?? stdout.columns ?? DEFAULT_COLUMNS;

  return (initialText = ""): InlineTtySpinner => {
    let currentText = initialText;
    let spinning = false;
    let startedNonTty = false;
    let frameIndex = 0;
    let timer: ReturnType<typeof setInterval> | null = null;

    const teardownSpinner = (): void => {
      if (!spinning) {
        return;
      }

      spinning = false;

      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }

      stdout.write(`${CLEAR_LINE}${SHOW_CURSOR}`);
    };

    const restoreCursorOnExit = (): void => {
      teardownSpinner();
    };

    const renderFrame = (): void => {
      const frame = BRAILLE_FRAMES[frameIndex % BRAILLE_FRAMES.length] ?? "⠋";
      const rendered = formatSpinnerFrame(frame, currentText, resolveColumns());
      stdout.write(`${CLEAR_LINE}${rendered}`);
    };

    const stopSpinnerInternal = (): void => {
      if (!spinning) {
        return;
      }

      process.off("exit", restoreCursorOnExit);
      teardownSpinner();
    };

    const settle = (
      symbol: string,
      color: string,
      stream: RawTtyOutputStream,
      text?: string
    ): void => {
      const tty = isTtyEnabled();
      stopSpinnerInternal();

      const finalText = text ?? currentText;
      const targetStream = tty ? stdout : stream;
      targetStream.write(formatSettledLine(symbol, color, finalText, tty));

      if (!tty) {
        startedNonTty = false;
      }
    };

    return {
      start: (text?: string): void => {
        if (text !== undefined) {
          currentText = text;
        }

        if (!isTtyEnabled()) {
          if (!startedNonTty && currentText.length > 0) {
            stdout.write(`${currentText}\n`);
          }

          startedNonTty = true;

          return;
        }

        if (spinning) {
          renderFrame();

          return;
        }

        spinning = true;
        frameIndex = 0;
        process.once("exit", restoreCursorOnExit);
        stdout.write(HIDE_CURSOR);
        renderFrame();

        timer = setInterval(() => {
          frameIndex = (frameIndex + 1) % BRAILLE_FRAMES.length;
          renderFrame();
        }, intervalMs);
      },

      update: (text: string): void => {
        currentText = text;

        if (spinning && isTtyEnabled()) {
          renderFrame();
        }
      },

      stop: (text?: string): void => {
        const tty = isTtyEnabled();
        stopSpinnerInternal();

        if (text !== undefined && text.length > 0) {
          stdout.write(`${text}\n`);
        }

        if (!tty) {
          startedNonTty = false;
        }
      },

      succeed: (text?: string): void => {
        settle("✓", ANSI_GREEN, stdout, text);
      },

      fail: (text?: string): void => {
        settle("✗", ANSI_RED, stderr, text);
      },

      warn: (text?: string): void => {
        settle("!", ANSI_YELLOW, stderr, text);
      },

      info: (text?: string): void => {
        settle("i", ANSI_CYAN, stdout, text);
      },
    };
  };
};
