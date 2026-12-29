import { describe, expect, it } from "bun:test";

import { createInlineTtySpinnerFactory } from "./inline-tty-spinner.ts";
import type { InlineTtySpinnerOutputStream } from "./inline-tty-spinner.ts";
import { HIDE_CURSOR, SHOW_CURSOR } from "./raw-tty-session.ts";

const CLEAR_LINE = "\r\u001B[2K";

const ANSI_ESCAPE_PATTERN =
  // oxlint-disable-next-line no-control-regex -- Stripping ANSI CSI escape sequences requires matching ESC (0x1b).
  /\u001B\[[0-?]*[ -/]*[@-~]/gu;

const stripAnsi = (text: string): string =>
  text.replace(ANSI_ESCAPE_PATTERN, "");

interface VirtualStdout {
  stream: InlineTtySpinnerOutputStream;
  chunks: string[];
  getOutput: () => string;
  setColumns: (columns: number | undefined) => void;
}

const createVirtualStdout = (options?: {
  isTTY?: boolean;
  columns?: number;
}): VirtualStdout => {
  const chunks: string[] = [];
  let columns = options?.columns;

  const stream: InlineTtySpinnerOutputStream = {
    isTTY: options?.isTTY ?? true,
    get columns(): number | undefined {
      return columns;
    },
    write(chunk: string): boolean {
      chunks.push(chunk);

      return true;
    },
  };

  return {
    stream,
    chunks,
    getOutput: () => chunks.join(""),
    setColumns: (nextColumns: number | undefined) => {
      columns = nextColumns;
    },
  };
};

describe("createInlineTtySpinnerFactory", () => {
  it("animates braille frames on TTY stdout, updates text, and erases cleanly on stop() without printing a line", async () => {
    const virtual = createVirtualStdout({ isTTY: true, columns: 80 });

    const createSpinner = createInlineTtySpinnerFactory({
      stdout: virtual.stream,
      intervalMs: 10,
    });

    const spinner = createSpinner("Fetching open issues...");
    spinner.start();

    await Bun.sleep(35);
    spinner.update("Almost ready...");
    await Bun.sleep(15);
    spinner.stop();

    const output = virtual.getOutput();

    expect(output.startsWith(HIDE_CURSOR)).toBe(true);
    expect(output).toContain("⠋");
    expect(output).toContain("⠙");
    expect(output).toContain("Fetching open issues...");
    expect(output).toContain("Almost ready...");
    expect(output.endsWith(`${CLEAR_LINE}${SHOW_CURSOR}`)).toBe(true);
    expect(output).not.toContain("\n");
    expect(output).not.toContain("\u001B[H\u001B[J");

    // Calling stop() again is an idempotent no-op and does not leak timers.
    const chunkCountAfterStop = virtual.chunks.length;
    spinner.stop();
    await Bun.sleep(25);
    expect(virtual.chunks.length).toBe(chunkCountAfterStop);
  });

  it('erases cleanly on stop("") and prints explicit text on stop(text)', () => {
    const emptyStopVirtual = createVirtualStdout({ isTTY: true, columns: 80 });

    const createEmptySpinner = createInlineTtySpinnerFactory({
      stdout: emptyStopVirtual.stream,
      intervalMs: 100,
    });

    const emptyStopSpinner = createEmptySpinner("Working...");
    emptyStopSpinner.start();
    emptyStopSpinner.stop("");

    const emptyOutput = emptyStopVirtual.getOutput();
    expect(emptyOutput.endsWith(`${CLEAR_LINE}${SHOW_CURSOR}`)).toBe(true);
    expect(emptyOutput).not.toContain("\n");

    const textStopVirtual = createVirtualStdout({ isTTY: true, columns: 80 });

    const createTextSpinner = createInlineTtySpinnerFactory({
      stdout: textStopVirtual.stream,
      intervalMs: 100,
    });

    const textStopSpinner = createTextSpinner("Working...");
    textStopSpinner.start();
    textStopSpinner.stop("Finished step");

    const textOutput = textStopVirtual.getOutput();
    expect(
      textOutput.endsWith(`${CLEAR_LINE}${SHOW_CURSOR}Finished step\n`)
    ).toBe(true);
  });

  it("writes settled status lines for succeed, fail, warn, and info after erasing the spinner line", () => {
    const cases = [
      { method: "succeed", symbol: "✓", text: "Token validated" },
      { method: "fail", symbol: "✗", text: "Token invalid" },
      { method: "warn", symbol: "!", text: "Rate limit low" },
      { method: "info", symbol: "i", text: "Using cached token" },
    ] as const;

    for (const testCase of cases) {
      const virtual = createVirtualStdout({ isTTY: true, columns: 80 });

      const createSpinner = createInlineTtySpinnerFactory({
        stdout: virtual.stream,
        intervalMs: 100,
      });

      const spinner = createSpinner("Checking...");
      spinner.start();
      spinner[testCase.method](testCase.text);

      const raw = virtual.getOutput();
      expect(raw).toContain(`${CLEAR_LINE}${SHOW_CURSOR}`);

      const afterRestore = raw.slice(
        raw.lastIndexOf(`${CLEAR_LINE}${SHOW_CURSOR}`) +
          `${CLEAR_LINE}${SHOW_CURSOR}`.length
      );

      expect(stripAnsi(afterRestore)).toBe(
        `${testCase.symbol} ${testCase.text}\n`
      );
    }

    // Omitting text on succeed() falls back to the current spinner text.
    const fallbackVirtual = createVirtualStdout({ isTTY: true, columns: 80 });

    const createFallback = createInlineTtySpinnerFactory({
      stdout: fallbackVirtual.stream,
      intervalMs: 100,
    });

    const fallbackSpinner = createFallback("Initial label");
    fallbackSpinner.start();
    fallbackSpinner.succeed();
    expect(stripAnsi(fallbackVirtual.getOutput())).toContain(
      "✓ Initial label\n"
    );
  });

  it("sanitizes newlines/tabs and clips active spinner lines to (columns ?? 80) - 1", () => {
    const narrowVirtual = createVirtualStdout({ isTTY: true, columns: 20 });

    const createNarrow = createInlineTtySpinnerFactory({
      stdout: narrowVirtual.stream,
      intervalMs: 100,
    });

    const narrowSpinner = createNarrow(
      "Line one\nLine two\twith a very long step description that would wrap"
    );

    narrowSpinner.start();

    const renderedFrameChunk = narrowVirtual.chunks.find((chunk) =>
      chunk.startsWith(CLEAR_LINE)
    );

    expect(renderedFrameChunk).toBeDefined();

    const visibleLine = stripAnsi(renderedFrameChunk ?? "").replace("\r", "");
    expect(visibleLine).not.toContain("\n");
    expect(visibleLine).not.toContain("\t");
    expect(visibleLine.length).toBeLessThanOrEqual(19);
    expect(visibleLine.endsWith("…")).toBe(true);

    // Narrowing further dynamically re-clips on update()
    narrowVirtual.setColumns(10);
    narrowSpinner.update("Still way too long for 10 cols");
    const updatedChunk = narrowVirtual.chunks.at(-1) ?? "";
    const updatedVisible = stripAnsi(updatedChunk).replace("\r", "");
    expect(updatedVisible.length).toBeLessThanOrEqual(9);
    narrowSpinner.stop();

    // Default columns falls back to 80 -> max 79 visible chars
    const defaultColsVirtual = createVirtualStdout({
      isTTY: true,
      columns: undefined,
    });

    const createDefaultCols = createInlineTtySpinnerFactory({
      stdout: defaultColsVirtual.stream,
      intervalMs: 100,
    });

    const defaultSpinner = createDefaultCols("x".repeat(120));
    defaultSpinner.start();

    const defaultChunk = defaultColsVirtual.chunks.find((chunk) =>
      chunk.startsWith(CLEAR_LINE)
    );

    const defaultVisible = stripAnsi(defaultChunk ?? "").replace("\r", "");
    expect(defaultVisible.length).toBe(79);
    defaultSpinner.stop();
  });

  it("registers a process.once('exit') cursor-restore safeguard while spinning and removes it on stop/settle", () => {
    const virtual = createVirtualStdout({ isTTY: true, columns: 80 });

    const createSpinner = createInlineTtySpinnerFactory({
      stdout: virtual.stream,
      intervalMs: 100,
    });

    const baselineCount = process.listenerCount("exit");
    const spinner = createSpinner("Running...");
    spinner.start();
    expect(process.listenerCount("exit")).toBe(baselineCount + 1);

    // Starting again while already spinning does not register a duplicate exit listener.
    spinner.start("Still running...");
    expect(process.listenerCount("exit")).toBe(baselineCount + 1);

    spinner.stop();
    expect(process.listenerCount("exit")).toBe(baselineCount);

    for (const method of ["succeed", "fail", "warn", "info"] as const) {
      spinner.start(`Settling via ${method}...`);
      expect(process.listenerCount("exit")).toBe(baselineCount + 1);
      spinner[method](`Done via ${method}`);
      expect(process.listenerCount("exit")).toBe(baselineCount);
    }

    // Simulate abrupt process exit while spinning.
    const exitVirtual = createVirtualStdout({ isTTY: true, columns: 80 });

    const createExitSpinner = createInlineTtySpinnerFactory({
      stdout: exitVirtual.stream,
      intervalMs: 100,
    });

    const beforeListeners = new Set(process.listeners("exit"));
    const exitSpinner = createExitSpinner("Abrupt exit test");
    exitSpinner.start();

    const added = process
      .listeners("exit")
      .filter((listener) => !beforeListeners.has(listener));

    expect(added).toHaveLength(1);

    process.emit("exit", 1);

    expect(process.listenerCount("exit")).toBe(baselineCount);
    expect(
      exitVirtual.getOutput().endsWith(`${CLEAR_LINE}${SHOW_CURSOR}`)
    ).toBe(true);

    // Subsequent stop() after exit restoration does not write duplicate SHOW_CURSOR.
    const countAfterExit = exitVirtual.chunks.length;
    exitSpinner.stop();
    expect(exitVirtual.chunks.length).toBe(countAfterExit);
  });

  it("falls back to plain non-ANSI output without timers or exit hooks when stdout is not a TTY", async () => {
    const virtualOut = createVirtualStdout({ isTTY: false });
    const virtualErr = createVirtualStdout({ isTTY: false });

    const baselineExitCount = process.listenerCount("exit");

    const createSpinner = createInlineTtySpinnerFactory({
      stdout: virtualOut.stream,
      stderr: virtualErr.stream,
      intervalMs: 5,
    });

    const spinner = createSpinner("Fetching open issues...");
    spinner.start();
    expect(process.listenerCount("exit")).toBe(baselineExitCount);

    spinner.update("Still fetching...");
    await Bun.sleep(25);
    spinner.stop();

    spinner.stop("Explicit stop line");
    spinner.succeed("Done");
    spinner.start("Next phase...");
    spinner.info("Note");
    spinner.warn("Caution");
    spinner.fail("Broken");

    const stdoutText = virtualOut.getOutput();
    const stderrText = virtualErr.getOutput();

    expect(stdoutText).not.toContain("\u001B[");
    expect(stderrText).not.toContain("\u001B[");
    expect(stdoutText).not.toContain("⠋");
    expect(stdoutText).toBe(
      "Fetching open issues...\nExplicit stop line\n✓ Done\nNext phase...\ni Note\n"
    );
    expect(stderrText).toBe("! Caution\n✗ Broken\n");
  });
});
