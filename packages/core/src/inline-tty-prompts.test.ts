import { describe, expect, it } from "bun:test";
import { PassThrough } from "node:stream";

import {
  PromptCancelledError,
  createInlineTtyPrompts,
  inlineConfirm,
  inlinePassword,
  inlineSelect,
} from "./inline-tty-prompts.ts";
import { ANSI_DIM, HIDE_CURSOR, SHOW_CURSOR } from "./raw-tty-session.ts";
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

describe("inlineSelect", () => {
  it("renders inline vertical list starting at index 0 with dimmed hints, submits on Enter, clears block, and writes settled line", async () => {
    const tty = createVirtualTty(false);

    const promise = inlineSelect("Select default Pipeline", {
      options: [
        {
          label: "Isolated (recommended)",
          value: "isolated",
          hint: "fresh conversation per Step",
        },
        {
          label: "Shared",
          value: "shared",
          hint: "shared conversation + fresh review/verify sub-agents",
        },
      ],
      stdin: tty.stdin,
      stdout: tty.stdout,
    });

    await waitForPromptRender();
    const rawBeforeSubmit = tty.getRawOutput();
    const strippedBeforeSubmit = tty.getStrippedOutput();

    expect(strippedBeforeSubmit).toContain("? Select default Pipeline");
    expect(strippedBeforeSubmit).toContain("❯ Isolated (recommended)");
    expect(strippedBeforeSubmit).toContain("fresh conversation per Step");
    expect(strippedBeforeSubmit).toContain("Shared");
    expect(rawBeforeSubmit).toContain(ANSI_DIM);
    expect(rawBeforeSubmit).toContain(HIDE_CURSOR);
    expect(tty.stdin.isRaw).toBe(true);

    tty.stdin.write("\r");
    const selected = await promise;

    expect(selected).toBe("isolated");
    expect(tty.getRawOutput()).not.toContain(SCREEN_CLEAR_SEQUENCE);
    expect(tty.getRawOutput()).toContain(SHOW_CURSOR);
    expect(tty.getStrippedOutput()).toContain(
      "? Select default Pipeline Isolated (recommended)\n"
    );
    expect(tty.rawModeHistory).toEqual([true, false]);
    expect(tty.stdin.isRaw).toBe(false);
    expect(tty.pauseCount()).toBe(1);
  });

  it("starts at default option and navigates with arrow keys and wrapping", async () => {
    const tty = createVirtualTty(false);

    const promise = inlineSelect("Choose option", {
      default: "second",
      options: [
        { label: "First", value: "first" },
        { label: "Second", value: "second" },
        { label: "Third", value: "third" },
      ],
      stdin: tty.stdin,
      stdout: tty.stdout,
    });

    await waitForPromptRender();
    expect(tty.getStrippedOutput()).toContain("❯ Second");

    // Down -> Third, Down -> wraps to First, Up -> wraps back to Third
    tty.stdin.write("\u001B[B");
    await waitForPromptRender();
    tty.stdin.write("\u001B[B");
    await waitForPromptRender();
    tty.stdin.write("\u001B[A");
    await waitForPromptRender();
    tty.stdin.write("\r");

    expect(await promise).toBe("third");
    expect(tty.getStrippedOutput()).toContain("? Choose option Third\n");
    expect(tty.getRawOutput()).toContain("\u001B[5A\u001B[J");
    expect(tty.getRawOutput()).not.toContain(SCREEN_CLEAR_SEQUENCE);
    expect(tty.stdin.isRaw).toBe(false);
  });

  it("navigates with j and k keys with wrapping and skips disabled options", async () => {
    const tty = createVirtualTty(false);

    const promise = inlineSelect("Pick one", {
      options: [
        { label: "Alpha", value: "a" },
        { label: "Beta (disabled)", value: "b", disabled: true },
        { label: "Gamma", value: "c" },
      ],
      stdin: tty.stdin,
      stdout: tty.stdout,
    });

    await waitForPromptRender();
    // j skips disabled Beta -> Gamma; j wraps -> Alpha; k wraps -> Gamma
    tty.stdin.write("j");
    await waitForPromptRender();
    tty.stdin.write("j");
    await waitForPromptRender();
    tty.stdin.write("k");
    await waitForPromptRender();
    tty.stdin.write("\r");

    expect(await promise).toBe("c");
    expect(tty.getStrippedOutput()).toContain("? Pick one Gamma\n");
  });

  it("clears active block, restores cursor and raw mode, and rejects with PromptCancelledError on Ctrl+C, Escape, AbortSignal, and EOF", async () => {
    const options = [
      { label: "One", value: "1" },
      { label: "Two", value: "2" },
    ];

    const clearFourLineBlock = "\u001B[4A\u001B[J";

    // Ctrl+C
    const ctrlCTty = createVirtualTty(false);

    const ctrlCPromise = inlineSelect("Pick", {
      options,
      stdin: ctrlCTty.stdin,
      stdout: ctrlCTty.stdout,
    });

    await waitForPromptRender();
    ctrlCTty.stdin.write("\u0003");
    await expectPromptCancelled(ctrlCPromise);
    expect(ctrlCTty.getRawOutput()).toContain(clearFourLineBlock);
    expect(ctrlCTty.getRawOutput()).toContain(SHOW_CURSOR);
    expect(ctrlCTty.stdin.isRaw).toBe(false);

    // Escape
    const escTty = createVirtualTty(false);

    const escPromise = inlineSelect("Pick", {
      options,
      stdin: escTty.stdin,
      stdout: escTty.stdout,
    });

    await waitForPromptRender();
    escTty.stdin.write("\u001B");
    await expectPromptCancelled(escPromise);
    expect(escTty.getRawOutput()).toContain(clearFourLineBlock);
    expect(escTty.getRawOutput()).toContain(SHOW_CURSOR);
    expect(escTty.stdin.isRaw).toBe(false);

    // AbortSignal
    const abortTty = createVirtualTty(false);
    const controller = new AbortController();

    const abortPromise = inlineSelect("Pick", {
      options,
      stdin: abortTty.stdin,
      stdout: abortTty.stdout,
      signal: controller.signal,
    });

    await waitForPromptRender();
    controller.abort();
    await expectPromptCancelled(abortPromise);
    expect(abortTty.getRawOutput()).toContain(clearFourLineBlock);
    expect(abortTty.getRawOutput()).toContain(SHOW_CURSOR);
    expect(abortTty.stdin.isRaw).toBe(false);

    // Pre-aborted AbortSignal
    const preAbortedTty = createVirtualTty(false);
    await expectPromptCancelled(
      inlineSelect("Pick", {
        options,
        stdin: preAbortedTty.stdin,
        stdout: preAbortedTty.stdout,
        signal: controller.signal,
      })
    );
    expect(preAbortedTty.rawModeHistory).toEqual([]);
    expect(preAbortedTty.getRawOutput()).toBe("");

    // stdin EOF
    const eofTty = createVirtualTty(false);

    const eofPromise = inlineSelect("Pick", {
      options,
      stdin: eofTty.stdin,
      stdout: eofTty.stdout,
    });

    await waitForPromptRender();
    eofTty.stdin.end();
    await expectPromptCancelled(eofPromise);
    expect(eofTty.getRawOutput()).toContain(clearFourLineBlock);
    expect(eofTty.getRawOutput()).toContain(SHOW_CURSOR);
    expect(eofTty.stdin.isRaw).toBe(false);
  });

  it("rejects when given an empty options array", async () => {
    const tty = createVirtualTty(false);
    let caught: unknown;

    try {
      await inlineSelect("Empty", {
        options: [],
        stdin: tty.stdin,
        stdout: tty.stdout,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught instanceof Error ? caught.message : "").toContain(
      "at least one option"
    );
  });
});

describe("inlinePassword", () => {
  it("masks input with *, never echoes raw secret, clears block, and writes non-secret settled line", async () => {
    const tty = createVirtualTty(false);
    const secret = "ghp_MySuperSecretToken42";

    const promise = inlinePassword("GitHub Personal Access Token:", {
      stdin: tty.stdin,
      stdout: tty.stdout,
    });

    await waitForPromptRender();
    expect(tty.stdin.isRaw).toBe(true);
    expect(tty.getRawOutput()).toContain(HIDE_CURSOR);

    for (const ch of secret) {
      tty.stdin.write(ch);
    }

    await waitForPromptRender();
    expect(tty.getStrippedOutput()).toContain("*".repeat(secret.length));
    expect(tty.getRawOutput()).not.toContain(secret);
    expect(tty.getRawOutput()).not.toContain("MySuperSecret");

    tty.stdin.write("\r");
    const result = await promise;

    expect(result).toBe(secret);
    expect(tty.getRawOutput()).toContain(CLEAR_ONE_LINE_BLOCK);
    expect(tty.getRawOutput()).not.toContain(SCREEN_CLEAR_SEQUENCE);
    expect(tty.getRawOutput()).toContain(SHOW_CURSOR);
    expect(tty.getRawOutput()).not.toContain(secret);
    expect(tty.getRawOutput()).not.toContain("ghp_");
    expect(tty.getStrippedOutput()).toContain(
      "? GitHub Personal Access Token: (hidden)\n"
    );
    expect(tty.rawModeHistory).toEqual([true, false]);
    expect(tty.stdin.isRaw).toBe(false);
    expect(tty.pauseCount()).toBe(1);
  });

  it("supports Backspace, Ctrl+U, multi-character paste chunks, and ignores non-printable control sequences", async () => {
    const tty = createVirtualTty(false);

    const promise = inlinePassword("Token:", {
      stdin: tty.stdin,
      stdout: tty.stdout,
    });

    await waitForPromptRender();

    // Type initial characters, then delete one with Backspace, then clear all with Ctrl+U
    tty.stdin.write("wrong");
    tty.stdin.write("\u007F");
    tty.stdin.write("\u0015");

    // Paste a multi-character chunk, interleave non-printable control sequences (Up, Left, Tab, Ctrl+A), then backspace 'X' and append '9'
    tty.stdin.write("ghp_pasted123X");
    tty.stdin.write("\u001B[A");
    tty.stdin.write("\u001B[D");
    tty.stdin.write("\t");
    tty.stdin.write("\u0001");
    tty.stdin.write("\b");
    tty.stdin.write("9");
    tty.stdin.write("\r");

    const result = await promise;

    expect(result).toBe("ghp_pasted1239");
    expect(tty.getRawOutput()).not.toContain("wrong");
    expect(tty.getRawOutput()).not.toContain("ghp_pasted1239");
    expect(tty.getRawOutput()).not.toContain("pasted");
    expect(tty.getStrippedOutput()).toContain("? Token: (hidden)\n");
  });

  it("clears active block, restores cursor and raw mode, never leaks typed secret, and rejects with PromptCancelledError on Ctrl+C, Escape, AbortSignal, and EOF", async () => {
    // Ctrl+C after typing part of a secret
    const ctrlCTty = createVirtualTty(false);

    const ctrlCPromise = inlinePassword("Secret:", {
      stdin: ctrlCTty.stdin,
      stdout: ctrlCTty.stdout,
    });

    await waitForPromptRender();
    ctrlCTty.stdin.write("partial_secret");
    ctrlCTty.stdin.write("\u0003");
    await expectPromptCancelled(ctrlCPromise);
    expect(ctrlCTty.getRawOutput()).toContain(CLEAR_ONE_LINE_BLOCK);
    expect(ctrlCTty.getRawOutput()).toContain(SHOW_CURSOR);
    expect(ctrlCTty.getRawOutput()).not.toContain("partial_secret");
    expect(ctrlCTty.stdin.isRaw).toBe(false);

    // Escape
    const escTty = createVirtualTty(false);

    const escPromise = inlinePassword("Secret:", {
      stdin: escTty.stdin,
      stdout: escTty.stdout,
    });

    await waitForPromptRender();
    escTty.stdin.write("\u001B");
    await expectPromptCancelled(escPromise);
    expect(escTty.getRawOutput()).toContain(CLEAR_ONE_LINE_BLOCK);
    expect(escTty.getRawOutput()).toContain(SHOW_CURSOR);
    expect(escTty.stdin.isRaw).toBe(false);

    // AbortSignal
    const abortTty = createVirtualTty(false);
    const controller = new AbortController();

    const abortPromise = inlinePassword("Secret:", {
      stdin: abortTty.stdin,
      stdout: abortTty.stdout,
      signal: controller.signal,
    });

    await waitForPromptRender();
    controller.abort();
    await expectPromptCancelled(abortPromise);
    expect(abortTty.getRawOutput()).toContain(CLEAR_ONE_LINE_BLOCK);
    expect(abortTty.getRawOutput()).toContain(SHOW_CURSOR);
    expect(abortTty.stdin.isRaw).toBe(false);

    // Pre-aborted AbortSignal
    const preAbortedTty = createVirtualTty(false);
    await expectPromptCancelled(
      inlinePassword("Secret:", {
        stdin: preAbortedTty.stdin,
        stdout: preAbortedTty.stdout,
        signal: controller.signal,
      })
    );
    expect(preAbortedTty.rawModeHistory).toEqual([]);
    expect(preAbortedTty.getRawOutput()).toBe("");

    // stdin EOF
    const eofTty = createVirtualTty(false);

    const eofPromise = inlinePassword("Secret:", {
      stdin: eofTty.stdin,
      stdout: eofTty.stdout,
    });

    await waitForPromptRender();
    eofTty.stdin.end();
    await expectPromptCancelled(eofPromise);
    expect(eofTty.getRawOutput()).toContain(CLEAR_ONE_LINE_BLOCK);
    expect(eofTty.getRawOutput()).toContain(SHOW_CURSOR);
    expect(eofTty.stdin.isRaw).toBe(false);
  });

  it("createInlineTtyPrompts exposes select and password bound to streams", async () => {
    const tty = createVirtualTty(false);

    const prompts = createInlineTtyPrompts({
      stdin: tty.stdin,
      stdout: tty.stdout,
    });

    const selectPromise = prompts.select("Mode?", {
      options: [
        { label: "Fast", value: "fast" },
        { label: "Safe", value: "safe" },
      ],
      default: "safe",
    });

    await waitForPromptRender();
    tty.stdin.write("\r");
    expect(await selectPromise).toBe("safe");

    const passwordPromise = prompts.password("API key:");
    await waitForPromptRender();
    tty.stdin.write("secret_key_77\r");
    expect(await passwordPromise).toBe("secret_key_77");
    expect(tty.getRawOutput()).not.toContain("secret_key_77");
  });
});
