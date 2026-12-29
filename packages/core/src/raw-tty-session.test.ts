import { describe, expect, it } from "bun:test";
import { PassThrough } from "node:stream";

import {
  CLEAR_TO_END,
  HIDE_CURSOR,
  SHOW_CURSOR,
  clearAnsiBlock,
  renderAnsiBlock,
  withRawTtySession,
} from "./raw-tty-session.ts";
import type {
  RawTtyInputStream,
  RawTtyOutputStream,
} from "./raw-tty-session.ts";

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

  Object.defineProperty(stdin, "isRaw", {
    configurable: true,
    enumerable: true,
    get: (): boolean => isRaw,
    set: (value: boolean): void => {
      isRaw = value;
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

const SESSION_SETTLE_MS = 10;

const countOccurrences = (haystack: string, needle: string): number =>
  haystack.split(needle).length - 1;

describe("withRawTtySession", () => {
  it("enters raw mode, queues and delivers keypress events in order, and restores non-raw paused state and cursor on completion", async () => {
    const tty = createVirtualTty(false);

    const keys = await withRawTtySession(
      { stdin: tty.stdin, stdout: tty.stdout },
      async ({ readKey }) => {
        expect(tty.stdin.isRaw).toBe(true);
        expect(tty.resumeCount()).toBeGreaterThanOrEqual(1);

        // Emit two keys before reading to verify queueing order
        tty.stdin.write("a");
        tty.stdin.write("\r");

        const first = await readKey();
        const second = await readKey();

        return [first, second];
      }
    );

    expect(keys[0]).toMatchObject({
      kind: "key",
      key: { name: "a", sequence: "a" },
    });
    expect(keys[1]).toMatchObject({
      kind: "key",
      key: { name: "return", sequence: "\r" },
    });
    expect(tty.rawModeHistory).toEqual([true, false]);
    expect(tty.stdin.isRaw).toBe(false);
    expect(tty.pauseCount()).toBe(1);
    expect(tty.getOutput()).toContain(SHOW_CURSOR);
    expect(tty.stdin.listenerCount("keypress")).toBe(0);
    expect(tty.stdin.listenerCount("end")).toBe(0);
    expect(tty.stdin.listenerCount("close")).toBe(0);
  });

  it("preserves prior raw mode without pausing stdin when stdin was already raw", async () => {
    const tty = createVirtualTty(true);

    await withRawTtySession(
      { stdin: tty.stdin, stdout: tty.stdout },
      async ({ readKey }) => {
        tty.stdin.write("x");
        const next = await readKey();

        expect(next).toMatchObject({
          kind: "key",
          key: { name: "x", sequence: "x" },
        });
      }
    );

    expect(tty.rawModeHistory).toEqual([true, true]);
    expect(tty.stdin.isRaw).toBe(true);
    expect(tty.pauseCount()).toBe(0);
    expect(countOccurrences(tty.getOutput(), SHOW_CURSOR)).toBe(1);
  });

  it("restores terminal state and removes listeners when the session callback throws", async () => {
    const tty = createVirtualTty(false);
    const baselineExitCount = process.listenerCount("exit");

    let caughtMessage: string | null = null;

    try {
      await withRawTtySession(
        { stdin: tty.stdin, stdout: tty.stdout },
        async () => {
          expect(process.listenerCount("exit")).toBe(baselineExitCount + 1);
          await Promise.resolve();
          throw new Error("boom");
        }
      );
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error);
    }

    expect(caughtMessage).toBe("boom");

    expect(process.listenerCount("exit")).toBe(baselineExitCount);
    expect(tty.rawModeHistory).toEqual([true, false]);
    expect(tty.stdin.isRaw).toBe(false);
    expect(tty.pauseCount()).toBe(1);
    expect(countOccurrences(tty.getOutput(), SHOW_CURSOR)).toBe(1);
    expect(tty.stdin.listenerCount("keypress")).toBe(0);
    expect(tty.stdin.listenerCount("end")).toBe(0);
    expect(tty.stdin.listenerCount("close")).toBe(0);
  });

  it("registers a process.once('exit') safeguard that restores cursor and raw mode idempotently and cleans up on exit", async () => {
    const tty = createVirtualTty(false);
    const controller = new AbortController();
    const baselineListeners = new Set(process.listeners("exit"));
    const baselineCount = process.listenerCount("exit");

    const sessionPromise = withRawTtySession(
      { stdin: tty.stdin, stdout: tty.stdout, signal: controller.signal },
      async ({ readKey }) => await readKey()
    );

    await Bun.sleep(SESSION_SETTLE_MS);

    const addedListeners = process
      .listeners("exit")
      .filter((listener) => !baselineListeners.has(listener));

    expect(process.listenerCount("exit")).toBe(baselineCount + 1);
    expect(addedListeners).toHaveLength(1);

    const [exitGuard] = addedListeners;

    if (exitGuard === undefined) {
      throw new Error("Expected process exit guard to be registered");
    }

    process.emit("exit", 1);

    expect(process.listenerCount("exit")).toBe(baselineCount);
    expect(tty.rawModeHistory).toEqual([true, false]);
    expect(tty.stdin.isRaw).toBe(false);
    expect(tty.pauseCount()).toBe(1);
    expect(countOccurrences(tty.getOutput(), SHOW_CURSOR)).toBe(1);

    // Second invocation is an idempotent no-op
    exitGuard(1);

    expect(tty.rawModeHistory).toEqual([true, false]);
    expect(tty.pauseCount()).toBe(1);
    expect(countOccurrences(tty.getOutput(), SHOW_CURSOR)).toBe(1);

    controller.abort("SIGTERM");
    expect(await sessionPromise).toEqual({ kind: "abort" });

    // Teardown does not duplicate restoration
    expect(process.listenerCount("exit")).toBe(baselineCount);
    expect(tty.rawModeHistory).toEqual([true, false]);
    expect(tty.pauseCount()).toBe(1);
    expect(countOccurrences(tty.getOutput(), SHOW_CURSOR)).toBe(1);
  });

  it("resolves pending readKey with abort when AbortSignal fires and handles pre-aborted signals", async () => {
    const tty = createVirtualTty(false);
    const controller = new AbortController();

    const sessionPromise = withRawTtySession(
      { stdin: tty.stdin, stdout: tty.stdout, signal: controller.signal },
      async ({ readKey }) => await readKey()
    );

    await Bun.sleep(SESSION_SETTLE_MS);
    controller.abort("SIGINT");

    expect(await sessionPromise).toEqual({ kind: "abort" });
    expect(tty.rawModeHistory).toEqual([true, false]);
    expect(tty.stdin.isRaw).toBe(false);

    // Pre-aborted signal returns abort immediately without hanging
    const preAborted = new AbortController();
    preAborted.abort("SIGTERM");

    const preAbortedResult = await withRawTtySession(
      { stdin: tty.stdin, stdout: tty.stdout, signal: preAborted.signal },
      async ({ readKey }) => await readKey()
    );

    expect(preAbortedResult).toEqual({ kind: "abort" });
  });

  it("resolves readKey with abort on stdin EOF (end) and does not hang on subsequent reads", async () => {
    const tty = createVirtualTty(false);

    const sessionPromise = withRawTtySession(
      { stdin: tty.stdin, stdout: tty.stdout },
      async ({ readKey }) => {
        const first = await readKey();
        const second = await readKey();

        return [first, second];
      }
    );

    await Bun.sleep(SESSION_SETTLE_MS);
    tty.stdin.end();

    expect(await sessionPromise).toEqual([
      { kind: "abort" },
      { kind: "abort" },
    ]);
    expect(tty.rawModeHistory).toEqual([true, false]);
    expect(tty.stdin.isRaw).toBe(false);
    expect(tty.pauseCount()).toBe(1);
  });

  it("resolves readKey with abort on stdin close event", async () => {
    const tty = createVirtualTty(false);

    const sessionPromise = withRawTtySession(
      { stdin: tty.stdin, stdout: tty.stdout },
      async ({ readKey }) => await readKey()
    );

    await Bun.sleep(SESSION_SETTLE_MS);
    tty.stdin.destroy();

    expect(await sessionPromise).toEqual({ kind: "abort" });
    expect(tty.rawModeHistory).toEqual([true, false]);
    expect(tty.stdin.isRaw).toBe(false);
  });
});

describe("ANSI block rendering", () => {
  it("renders initial and updated blocks in-place using cursor-up + clear-to-end without full-screen clear", () => {
    const tty = createVirtualTty(false);

    tty.stdout.write(HIDE_CURSOR);
    const firstCount = renderAnsiBlock(tty.stdout, ["line 1", "line 2"], 0);
    expect(firstCount).toBe(2);

    const secondCount = renderAnsiBlock(
      tty.stdout,
      ["updated 1", "updated 2", "updated 3"],
      firstCount
    );

    expect(secondCount).toBe(3);

    clearAnsiBlock(tty.stdout, secondCount);
    clearAnsiBlock(tty.stdout, 0);

    const output = tty.getOutput();
    expect(output).toBe(
      `${HIDE_CURSOR}line 1\nline 2\n\u001B[2A${CLEAR_TO_END}updated 1\nupdated 2\nupdated 3\n\u001B[3A${CLEAR_TO_END}`
    );
    expect(output).not.toContain("\u001B[H\u001B[J");
  });
});
