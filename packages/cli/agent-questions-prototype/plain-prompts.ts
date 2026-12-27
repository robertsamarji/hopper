import { emitKeypressEvents } from "node:readline";

export class PlainPromptCancelledError extends Error {
  constructor(message = "Cancelled") {
    super(message);
    this.name = "PromptCancelledError";
  }
}

export interface PlainSelectOption {
  label: string;
  value: string;
}

export interface PromptDriverLike {
  select: (
    message: string,
    options: { options: PlainSelectOption[] }
  ) => Promise<string>;
  multiselect: (
    message: string,
    options: { options: PlainSelectOption[]; min?: number }
  ) => Promise<string[]>;
  text: (
    message: string,
    options?: { placeholder?: string }
  ) => Promise<string>;
}

export interface SpinnerLike {
  start: (text?: string) => void;
  stop: (text?: string) => void;
  update: (text: string) => void;
}

interface KeypressEvent {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
}

const isCancelKey = (key: KeypressEvent): boolean =>
  key.name === "escape" ||
  key.sequence === "\u001b" ||
  key.sequence === "\u0003" ||
  (key.ctrl === true && key.name === "c");

const renderBlock = (lines: string[], prevLines: number): number => {
  if (prevLines > 0) {
    process.stdout.write(`\x1b[${prevLines}A\x1b[J`);
  }

  process.stdout.write(`${lines.join("\n")}\n`);

  return lines.length;
};

const clearBlock = (prevLines: number): void => {
  if (prevLines > 0) {
    process.stdout.write(`\x1b[${prevLines}A\x1b[J`);
  }
};

const withRawKeys = async <T>(
  signal: AbortSignal | undefined,
  run: (readKey: () => Promise<KeypressEvent | null>) => Promise<T>
): Promise<T> => {
  const stdin = process.stdin;
  emitKeypressEvents(stdin);
  const wasRaw = Boolean((stdin as { isRaw?: boolean }).isRaw);
  stdin.setRawMode(true);
  stdin.resume();

  const queue: Array<KeypressEvent | null> = [];
  let resolver: ((key: KeypressEvent | null) => void) | null = null;

  const push = (item: KeypressEvent | null): void => {
    if (resolver !== null) {
      const next = resolver;
      resolver = null;
      next(item);

      return;
    }

    queue.push(item);
  };

  const onKeypress = (sequence: string, key: KeypressEvent): void => {
    push({ ...key, sequence: key?.sequence ?? sequence });
  };

  const onAbort = (): void => {
    push(null);
  };

  stdin.on("keypress", onKeypress);
  signal?.addEventListener("abort", onAbort, { once: true });

  const readKey = (): Promise<KeypressEvent | null> => {
    if (queue.length > 0) {
      return Promise.resolve(queue.shift() ?? null);
    }

    return new Promise((resolve) => {
      resolver = resolve;
    });
  };

  try {
    return await run(readKey);
  } finally {
    stdin.off("keypress", onKeypress);
    signal?.removeEventListener("abort", onAbort);
    stdin.setRawMode(wasRaw);

    if (!wasRaw) {
      stdin.pause();
    }
  }
};

export const createPlainSpinnerFactory = () => {
  const frames = ["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷"];

  return (initialText = ""): SpinnerLike => {
    let text = initialText;
    let index = 0;
    let timer: ReturnType<typeof setInterval> | null = null;

    const render = (): void => {
      const frame = frames[index % frames.length] ?? "-";
      index += 1;
      process.stdout.write(`\r\x1b[2K\x1b[36m${frame}\x1b[0m ${text}`);
    };

    const clear = (): void => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }

      process.stdout.write("\r\x1b[2K");
    };

    return {
      start(nextText?: string): void {
        if (nextText !== undefined) {
          text = nextText;
        }

        clear();
        render();
        timer = setInterval(render, 80);
      },
      update(nextText: string): void {
        text = nextText;
        render();
      },
      stop(finalText?: string): void {
        clear();

        if (finalText !== undefined && finalText.length > 0) {
          process.stdout.write(`${finalText}\n`);
        }
      },
    };
  };
};

export const createPlainPromptDriver = (
  signal?: AbortSignal
): PromptDriverLike => ({
  select: async (message, { options }) =>
    await withRawKeys(signal, async (readKey) => {
      let cursor = 0;
      let prevLines = 0;

      const draw = (): void => {
        const lines = [
          `\x1b[36m?\x1b[0m \x1b[1m${message}\x1b[0m`,
          `\x1b[90m  Up/Down move • Enter select • Esc/Ctrl+C cancel\x1b[0m`,
          ...options.map((opt, idx) =>
            idx === cursor
              ? `  \x1b[36m❯ ${idx + 1}. ${opt.label}\x1b[0m`
              : `    \x1b[90m${idx + 1}.\x1b[0m ${opt.label}`
          ),
        ];
        prevLines = renderBlock(lines, prevLines);
      };

      draw();

      while (true) {
        const key = await readKey();

        if (key === null || isCancelKey(key)) {
          clearBlock(prevLines);

          if (key?.ctrl === true && key.name === "c") {
            process.kill(process.pid, "SIGINT");
          }

          throw new PlainPromptCancelledError();
        }

        if (key.name === "up" || key.name === "k") {
          cursor = (cursor - 1 + options.length) % options.length;
          draw();
        } else if (key.name === "down" || key.name === "j") {
          cursor = (cursor + 1) % options.length;
          draw();
        } else if (key.name === "return" || key.name === "enter") {
          clearBlock(prevLines);

          return options[cursor]?.value ?? "";
        }
      }
    }),

  multiselect: async (message, { options }) =>
    await withRawKeys(signal, async (readKey) => {
      let cursor = 0;
      const selected = new Set<string>();
      let prevLines = 0;

      const draw = (): void => {
        const lines = [
          `\x1b[36m?\x1b[0m \x1b[1m${message}\x1b[0m`,
          `\x1b[90m  Up/Down move • Space toggle • Enter submit (0 = skip) • Esc/Ctrl+C cancel\x1b[0m`,
          ...options.map((opt, idx) => {
            const box = selected.has(opt.value)
              ? "\x1b[32m[x]\x1b[0m"
              : "\x1b[90m[ ]\x1b[0m";
            const pointer = idx === cursor ? "\x1b[36m❯\x1b[0m" : " ";

            return `  ${pointer} ${box} ${opt.label}`;
          }),
        ];
        prevLines = renderBlock(lines, prevLines);
      };

      draw();

      while (true) {
        const key = await readKey();

        if (key === null || isCancelKey(key)) {
          clearBlock(prevLines);

          if (key?.ctrl === true && key.name === "c") {
            process.kill(process.pid, "SIGINT");
          }

          throw new PlainPromptCancelledError();
        }

        if (key.name === "up" || key.name === "k") {
          cursor = (cursor - 1 + options.length) % options.length;
          draw();
        } else if (key.name === "down" || key.name === "j") {
          cursor = (cursor + 1) % options.length;
          draw();
        } else if (key.name === "space") {
          const val = options[cursor]?.value;

          if (val !== undefined) {
            if (selected.has(val)) {
              selected.delete(val);
            } else {
              selected.add(val);
            }
          }

          draw();
        } else if (key.name === "return" || key.name === "enter") {
          clearBlock(prevLines);

          return options
            .filter((opt) => selected.has(opt.value))
            .map((opt) => opt.value);
        }
      }
    }),

  text: async (message, opts) =>
    await withRawKeys(signal, async (readKey) => {
      let buffer = "";
      let prevLines = 0;

      const draw = (): void => {
        const display =
          buffer.length > 0
            ? buffer
            : `\x1b[90m${opts?.placeholder ?? "Type your answer..."}\x1b[0m`;
        const lines = [
          `\x1b[36m?\x1b[0m \x1b[1m${message}\x1b[0m`,
          `  \x1b[36m❯\x1b[0m ${display}`,
        ];
        prevLines = renderBlock(lines, prevLines);
      };

      draw();

      while (true) {
        const key = await readKey();

        if (key === null || isCancelKey(key)) {
          clearBlock(prevLines);

          if (key?.ctrl === true && key.name === "c") {
            process.kill(process.pid, "SIGINT");
          }

          throw new PlainPromptCancelledError();
        }

        if (key.name === "return" || key.name === "enter") {
          clearBlock(prevLines);

          return buffer.trim();
        }

        if (key.name === "backspace") {
          buffer = buffer.slice(0, -1);
          draw();
        } else if (
          key.sequence !== undefined &&
          key.ctrl !== true &&
          key.meta !== true &&
          key.sequence >= " "
        ) {
          buffer += key.sequence;
          draw();
        }
      }
    }),
});
