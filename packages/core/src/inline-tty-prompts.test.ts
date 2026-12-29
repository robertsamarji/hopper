import { describe, expect, it } from "bun:test";
import { PassThrough } from "node:stream";

import {
  PromptCancelledError,
  createInlineTtyPrompts,
  inlineConfirm,
} from "./inline-tty-prompts.ts";
import { HIDE_CURSOR, SHOW_CURSOR } from "./raw-tty-session.ts";
import type {
  RawTtyInputStream,
  RawTtyOutputStream,
} from "./raw-tty-session.ts";

const ANSI_ESCAPE_PATTERN =
  // oxlint-disable-next-line no-control-regex -- Stripping ANSI CSI escape sequences requires matching ESC (0x1b).
  /\u001B\[[0-?]*[ -/]*[@-~]/gu;

const CLEAR_ONE_LINE_BLOCK = "\u001B[1A\u001B[J";
const SCREEN_CLEAR_SEQUENCE = "\u001B[H\u001B[J";

const stripAnsi = (text: string): string =>
  text.replace(ANSI_ESCAPE_PATTERN, "");

interface VirtualTty {
  stdin: RawTtyInputStream & PassThrough;
  stdout: RawTtyOutputStream;
  getRawOutput: () => string;
  getStrippedOutput: () => string;
  rawModeHistory: boolean[];
  pauseCount: () => number;
}

const createVirtualTty = (initialIsRaw = false): VirtualTty => {
  const passThrough = new PassThrough();
  const rawModeHistory: boolean[] = [];
  let isRaw = initialIsRaw;
  let paused = 0;

  const originalPause = passThrough.pause.bind(passThrough);

  const stdin = Object.assign(passThrough, {
    setRawMode(mode: boolean): void {
      isRaw = mode;
      rawModeHistory.push(mode);
    },
    pause(): PassThrough {
      paused += 1;

      return originalPause();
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
    getRawOutput: () => chunks.join(""),
    getStrippedOutput: () => stripAnsi(chunks.join("")),
    rawModeHistory,
    pauseCount: () => paused,
  };
};

const waitForPromptRender = async (): Promise<void> => {
  await Bun.sleep(10);
};

const expectPromptCancelled = async (
  promise: Promise<unknown>
): Promise<void> => {
  let caught: unknown;

  try {
    await promise;
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(Error);
  expect(caught).toBeInstanceOf(PromptCancelledError);
  expect(caught instanceof Error ? caught.name : "").toBe(
    "PromptCancelledError"
  );
};

describe("inlineConfirm", () => {
  it.each(["y", "Y"])(
    "renders (y/N) by default, accepts %j, clears active block, and writes settled Yes line",
    async (key) => {
      const tty = createVirtualTty(false);

      const promise = inlineConfirm("Proceed with deployment?", {
        stdin: tty.stdin,
        stdout: tty.stdout,
      });

      await waitForPromptRender();
      expect(tty.getStrippedOutput()).toContain(
        "? Proceed with deployment? (y/N)"
      );
      expect(tty.stdin.isRaw).toBe(true);
      expect(tty.getRawOutput()).toContain(HIDE_CURSOR);

      tty.stdin.write(key);
      const answer = await promise;

      expect(answer).toBe(true);
      expect(tty.getRawOutput()).toContain(CLEAR_ONE_LINE_BLOCK);
      expect(tty.getRawOutput()).not.toContain(SCREEN_CLEAR_SEQUENCE);
      expect(tty.getRawOutput()).toContain(SHOW_CURSOR);
      expect(tty.getStrippedOutput()).toContain(
        "? Proceed with deployment? Yes\n"
      );
      expect(tty.rawModeHistory).toEqual([true, false]);
      expect(tty.stdin.isRaw).toBe(false);
      expect(tty.pauseCount()).toBe(1);
    }
  );

  it.each(["n", "N"])(
    "accepts %j, clears active block, and writes settled No line",
    async (key) => {
      const tty = createVirtualTty(false);

      const promise = inlineConfirm("Delete 2 runs?", {
        default: true,
        stdin: tty.stdin,
        stdout: tty.stdout,
      });

      await waitForPromptRender();
      expect(tty.getStrippedOutput()).toContain("? Delete 2 runs? (Y/n)");

      tty.stdin.write(key);
      const answer = await promise;

      expect(answer).toBe(false);
      expect(tty.getRawOutput()).toContain(CLEAR_ONE_LINE_BLOCK);
      expect(tty.getStrippedOutput()).toContain("? Delete 2 runs? No\n");
      expect(tty.rawModeHistory).toEqual([true, false]);
      expect(tty.stdin.isRaw).toBe(false);
    }
  );

  it("accepts Enter to select default: false and default: true", async () => {
    const ttyFalse = createVirtualTty(false);

    const promiseFalse = inlineConfirm("Start Flow?", {
      default: false,
      stdin: ttyFalse.stdin,
      stdout: ttyFalse.stdout,
    });

    await waitForPromptRender();
    expect(ttyFalse.getStrippedOutput()).toContain("? Start Flow? (y/N)");

    ttyFalse.stdin.write("\r");
    expect(await promiseFalse).toBe(false);
    expect(ttyFalse.getStrippedOutput()).toContain("? Start Flow? No\n");

    const ttyTrue = createVirtualTty(false);

    const promiseTrue = inlineConfirm("Start Flow?", {
      default: true,
      stdin: ttyTrue.stdin,
      stdout: ttyTrue.stdout,
    });

    await waitForPromptRender();
    expect(ttyTrue.getStrippedOutput()).toContain("? Start Flow? (Y/n)");

    ttyTrue.stdin.write("\r");
    expect(await promiseTrue).toBe(true);
    expect(ttyTrue.getStrippedOutput()).toContain("? Start Flow? Yes\n");
  });

  it("ignores unrelated keys until a valid confirmation key is pressed", async () => {
    const tty = createVirtualTty(false);

    const promise = inlineConfirm("Continue?", {
      stdin: tty.stdin,
      stdout: tty.stdout,
    });

    await waitForPromptRender();
    tty.stdin.write("x");
    tty.stdin.write("1");
    tty.stdin.write(" ");
    tty.stdin.write("y");

    expect(await promise).toBe(true);
    expect(tty.getStrippedOutput()).toContain("? Continue? Yes\n");
  });

  it("clears active block, restores cursor and raw mode, and rejects with PromptCancelledError on Ctrl+C", async () => {
    const tty = createVirtualTty(false);

    const promise = inlineConfirm("Delete run?", {
      stdin: tty.stdin,
      stdout: tty.stdout,
    });

    await waitForPromptRender();
    tty.stdin.write("\u0003");

    await expectPromptCancelled(promise);
    expect(tty.getRawOutput()).toContain(CLEAR_ONE_LINE_BLOCK);
    expect(tty.getRawOutput()).toContain(SHOW_CURSOR);
    expect(tty.getStrippedOutput()).not.toContain("Yes");
    expect(tty.getStrippedOutput()).not.toContain("No");
    expect(tty.rawModeHistory).toEqual([true, false]);
    expect(tty.stdin.isRaw).toBe(false);
    expect(tty.pauseCount()).toBe(1);
  });

  it("clears active block, restores cursor and raw mode, and rejects with PromptCancelledError on Escape", async () => {
    const tty = createVirtualTty(false);

    const promise = inlineConfirm("Delete run?", {
      stdin: tty.stdin,
      stdout: tty.stdout,
    });

    await waitForPromptRender();
    tty.stdin.write("\u001B");

    await expectPromptCancelled(promise);
    expect(tty.getRawOutput()).toContain(CLEAR_ONE_LINE_BLOCK);
    expect(tty.getRawOutput()).toContain(SHOW_CURSOR);
    expect(tty.rawModeHistory).toEqual([true, false]);
    expect(tty.stdin.isRaw).toBe(false);
  });

  it("clears active block, restores cursor and raw mode, and rejects with PromptCancelledError on AbortSignal", async () => {
    const tty = createVirtualTty(false);
    const controller = new AbortController();

    const promise = inlineConfirm("Delete run?", {
      stdin: tty.stdin,
      stdout: tty.stdout,
      signal: controller.signal,
    });

    await waitForPromptRender();
    controller.abort();

    await expectPromptCancelled(promise);
    expect(tty.getRawOutput()).toContain(CLEAR_ONE_LINE_BLOCK);
    expect(tty.getRawOutput()).toContain(SHOW_CURSOR);
    expect(tty.rawModeHistory).toEqual([true, false]);
    expect(tty.stdin.isRaw).toBe(false);
  });

  it("rejects immediately with PromptCancelledError when AbortSignal is already aborted", async () => {
    const tty = createVirtualTty(false);
    const controller = new AbortController();
    controller.abort();

    await expectPromptCancelled(
      inlineConfirm("Delete run?", {
        stdin: tty.stdin,
        stdout: tty.stdout,
        signal: controller.signal,
      })
    );
    expect(tty.rawModeHistory).toEqual([]);
    expect(tty.getRawOutput()).toBe("");
  });

  it("clears active block, restores cursor and raw mode, and rejects with PromptCancelledError on stdin EOF", async () => {
    const tty = createVirtualTty(false);

    const promise = inlineConfirm("Delete run?", {
      stdin: tty.stdin,
      stdout: tty.stdout,
    });

    await waitForPromptRender();
    tty.stdin.end();

    await expectPromptCancelled(promise);
    expect(tty.getRawOutput()).toContain(CLEAR_ONE_LINE_BLOCK);
    expect(tty.getRawOutput()).toContain(SHOW_CURSOR);
    expect(tty.rawModeHistory).toEqual([true, false]);
    expect(tty.stdin.isRaw).toBe(false);
  });

  it("createInlineTtyPrompts returns a confirm driver bound to streams and supports composing signals via withSignal", async () => {
    const tty = createVirtualTty(false);

    const basePrompts = createInlineTtyPrompts({
      stdin: tty.stdin,
      stdout: tty.stdout,
    });

    const confirmPromise = basePrompts.confirm("Proceed?", { default: true });

    await waitForPromptRender();
    tty.stdin.write("\r");

    expect(await confirmPromise).toBe(true);
    expect(tty.getStrippedOutput()).toContain("? Proceed? Yes\n");

    const cancelTty = createVirtualTty(false);
    const baseController = new AbortController();
    const scopeController = new AbortController();

    const scopedPrompts = createInlineTtyPrompts({
      stdin: cancelTty.stdin,
      stdout: cancelTty.stdout,
      signal: baseController.signal,
    }).withSignal(scopeController.signal);

    const scopedPromise = scopedPrompts.confirm("Start Flow?");

    await waitForPromptRender();
    scopeController.abort();

    await expectPromptCancelled(scopedPromise);
    expect(cancelTty.getRawOutput()).toContain(CLEAR_ONE_LINE_BLOCK);
    expect(cancelTty.getRawOutput()).toContain(SHOW_CURSOR);
    expect(cancelTty.stdin.isRaw).toBe(false);
  });
});
