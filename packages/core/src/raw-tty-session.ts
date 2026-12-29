import { emitKeypressEvents } from "node:readline";

export const HIDE_CURSOR = "\u001B[?25l";
export const SHOW_CURSOR = "\u001B[?25h";
export const CLEAR_TO_END = "\u001B[J";
export const ANSI_CYAN = "\u001B[36m";
export const ANSI_GREEN = "\u001B[32m";
export const ANSI_BOLD = "\u001B[1m";
export const ANSI_DIM = "\u001B[90m";
export const ANSI_RESET = "\u001B[0m";

export interface RawTtyInputStream extends NodeJS.ReadableStream {
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => void;
  resume: () => this;
  pause: () => this;
}

export interface RawTtyOutputStream {
  write: (chunk: string) => boolean;
}

export interface KeypressEvent {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
}

export type KeyReadResult =
  | { kind: "key"; key: KeypressEvent }
  | { kind: "abort" };

export interface RawTtySessionOptions {
  stdin: RawTtyInputStream;
  stdout: RawTtyOutputStream;
  signal?: AbortSignal;
}

export interface RawTtySession {
  readKey: () => Promise<KeyReadResult>;
}

export const clearAnsiBlock = (
  stdout: RawTtyOutputStream,
  prevLines: number
): void => {
  if (prevLines > 0) {
    stdout.write(`\u001B[${prevLines}A${CLEAR_TO_END}`);
  }
};

export const renderAnsiBlock = (
  stdout: RawTtyOutputStream,
  lines: readonly string[],
  prevLines: number
): number => {
  clearAnsiBlock(stdout, prevLines);
  stdout.write(`${lines.join("\n")}\n`);

  return lines.length;
};

export const withRawTtySession = async <T>(
  options: RawTtySessionOptions,
  run: (session: RawTtySession) => Promise<T>
): Promise<T> => {
  const { stdin, stdout, signal } = options;

  emitKeypressEvents(stdin);

  const wasRaw = Boolean(stdin.isRaw);
  let restored = false;

  const restoreTerminal = (): void => {
    if (restored) {
      return;
    }

    restored = true;
    stdout.write(SHOW_CURSOR);
    stdin.setRawMode?.(wasRaw);

    if (!wasRaw) {
      stdin.pause();
    }
  };

  stdin.setRawMode?.(true);
  stdin.resume();
  process.once("exit", restoreTerminal);

  const queue: KeyReadResult[] = [];
  let pendingResolve: ((item: KeyReadResult) => void) | null = null;
  let streamEnded = false;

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
    if (streamEnded) {
      return;
    }

    streamEnded = true;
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

    if (signal?.aborted === true || streamEnded) {
      return { kind: "abort" };
    }

    const { promise, resolve } = Promise.withResolvers<KeyReadResult>();
    pendingResolve = resolve;

    return await promise;
  };

  try {
    return await run({ readKey });
  } finally {
    process.off("exit", restoreTerminal);
    stdin.off("keypress", onKeypress);
    stdin.off("end", onStreamEnded);
    stdin.off("close", onStreamEnded);
    signal?.removeEventListener("abort", onAbort);
    restoreTerminal();
  }
};
